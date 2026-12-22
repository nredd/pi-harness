/**
 * `/handoff [focus]`: draft a structured handoff brief from the Orchestration Spine plus model
 * synthesis (with deterministic offline fallback), let the user review/edit it in an overlay,
 * and start a fresh session seeded with the edited brief and source session provenance.
 */

import { closeSync, existsSync, mkdirSync, openSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	buildSessionContext,
	convertToLlm,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type FileOperations,
	type SessionManager,
} from "@earendil-works/pi-coding-agent";
import { isChildSession } from "../child.ts";
import { extractFileOpsFromMessages } from "../compaction/precompact.ts";
import { collectOrchestrationSpine, formatOrchestrationSpine, type OrchestrationSpine } from "../compaction/spine.ts";
import { notifyDiagnostic } from "../report.ts";
import { emitRouterOutcome } from "../router-admit.ts";
import { contentText } from "../titles/logic.ts";
import { type OverlayAction, TextOverlayComponent } from "./overlay.ts";

/** Custom message type written to the fresh session seeded by `/handoff`. */
export const HANDOFF_MESSAGE_TYPE = "session-kit:handoff";

/** System prompt used when synthesizing a handoff brief with the active model. */
export const HANDOFF_SYSTEM_PROMPT =
	"You are preparing a concise, actionable handoff brief so a fresh coding-agent session can " +
	"continue seamlessly. Preserve concrete facts: objective, current progress, key decisions, " +
	"touched files, open risks, and the immediate next step. Do not invent facts.";

const HANDOFF_MAX_TOKENS = 1_536;
const HANDOFF_TIMEOUT_MS = 30_000;
const MAX_RECENT_MESSAGES = 16;

/** Provenance metadata linking a handoff brief back to its source session. */
export interface HandoffProvenance {
	sessionId: string;
	sessionFile?: string;
	sessionName?: string;
}

/** Build the deterministic provenance footer appended to every handoff brief. */
export function formatProvenance(provenance: HandoffProvenance): string {
	const lines = ["## Source Session", `- Session ID: \`${provenance.sessionId}\``];
	if (provenance.sessionName) lines.push(`- Session Name: ${provenance.sessionName}`);
	if (provenance.sessionFile) lines.push(`- Session File: \`${provenance.sessionFile}\``);
	return lines.join("\n");
}

function summarizeRecentMessages(messages: ReturnType<typeof buildSessionContext>["messages"]): string {
	const llm = convertToLlm(messages).slice(-MAX_RECENT_MESSAGES);
	const lines: string[] = [];
	for (const msg of llm) {
		const role = msg.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = contentText(msg.content).trim().replace(/\s+/g, " ");
		if (!text) continue;
		lines.push(`- ${role}: ${text.slice(0, 240)}`);
	}
	return lines.join("\n");
}

/** Build a deterministic offline handoff brief from the Orchestration Spine, recent context, and focus. */
export function buildOfflineBrief(
	spine: OrchestrationSpine,
	focus: string,
	provenance: HandoffProvenance,
	recentSummary: string,
): string {
	const sections: string[] = ["# Session Handoff"];
	if (focus) sections.push(`## Focus\n${focus}`);
	const spineBlock = formatOrchestrationSpine(spine);
	if (spineBlock) sections.push(`## Orchestration State\n${spineBlock}`);
	if (recentSummary) sections.push(`## Recent Context\n${recentSummary}`);
	sections.push(formatProvenance(provenance));
	return sections.join("\n\n");
}

/** Ensure the final handoff brief always carries source session provenance. */
export function ensureProvenance(brief: string, provenance: HandoffProvenance): string {
	if (brief.includes(provenance.sessionId)) return brief;
	return `${brief.trimEnd()}\n\n${formatProvenance(provenance)}`;
}

/** Draft a handoff brief using the Orchestration Spine + model synthesis, falling back offline. */
export async function draftHandoffBrief(
	pi: Pick<ExtensionAPI, "events" | "getSessionName"> & Partial<Pick<ExtensionAPI, "appendUsage">>,
	ctx: ExtensionContext,
	focus: string,
): Promise<{ brief: string; provenance: HandoffProvenance; spine: OrchestrationSpine; synthesized: boolean }> {
	const provenance: HandoffProvenance = {
		sessionId: ctx.sessionManager.getSessionId(),
		sessionFile: ctx.sessionManager.getSessionFile(),
		sessionName: pi.getSessionName()?.trim() || undefined,
	};
	const projected = buildSessionContext(ctx.sessionManager.getBranch());
	const fileOps: FileOperations = { read: new Set(), written: new Set(), edited: new Set() };
	extractFileOpsFromMessages(projected.messages, fileOps);
	const spine = collectOrchestrationSpine(pi, ctx, fileOps);
	const recentSummary = summarizeRecentMessages(projected.messages);
	const fallback = buildOfflineBrief(spine, focus, provenance, recentSummary);

	const model = ctx.model;
	if (!model || (model.api !== "pi-virtual" && !ctx.modelRegistry.hasConfiguredAuth(model))) {
		return { brief: fallback, provenance, spine, synthesized: false };
	}

	try {
		const promptParts = [
			focus ? `Requested focus for the next session:\n${focus}` : "No specific focus override provided.",
			`Structured state and recent context:\n${fallback}`,
		];
		const stream = ctx.modelRegistry.streamSimple(
			model,
			{
				systemPrompt: HANDOFF_SYSTEM_PROMPT,
				messages: [
					{
						role: "user",
						content: [{ type: "text", text: promptParts.join("\n\n") }],
						timestamp: Date.now(),
					},
				],
			},
			{ maxTokens: HANDOFF_MAX_TOKENS, signal: AbortSignal.timeout(HANDOFF_TIMEOUT_MS) },
		);
		const response = await stream.result();
		emitRouterOutcome(pi.events, response);
		if (response.usage && typeof pi.appendUsage === "function") {
			pi.appendUsage({
				kind: "handoff",
				provider: response.provider || model.provider,
				model: response.model || model.id,
				usage: response.usage,
			});
		}
		if (response.stopReason === "error" || response.stopReason === "aborted") {
			return { brief: fallback, provenance, spine, synthesized: false };
		}
		const text = contentText(response.content).trim();
		if (!text) return { brief: fallback, provenance, spine, synthesized: false };
		return { brief: ensureProvenance(text, provenance), provenance, spine, synthesized: true };
	} catch {
		return { brief: fallback, provenance, spine, synthesized: false };
	}
}

async function confirmBriefInOverlay(ctx: ExtensionCommandContext, initialBrief: string): Promise<string | undefined> {
	let current = initialBrief;
	while (true) {
		let mounted = false;
		const action = await ctx.ui.custom<OverlayAction>(
			(tui, theme, _keybindings, done) => {
				mounted = true;
				return new TextOverlayComponent({
					title: "Confirm /handoff brief",
					body: current,
					mode: "confirm",
					theme,
					requestRender: () => tui.requestRender(),
					onDone: done,
				});
			},
			{ overlay: true, blocked: { kind: "permission", message: "Confirm session handoff" } },
		);
		if (!mounted) return current;
		if (action === "confirm") return current;
		if (action === "edit") {
			const edited = await ctx.ui.editor("Edit handoff brief", current);
			if (edited !== undefined && edited.trim() !== "") current = edited;
			continue;
		}
		return undefined;
	}
}

/**
 * Write a new session's file now, without adding a message to it.
 *
 * Pi creates the file only once a session holds a user or assistant message. Writing the manager's
 * entries in the documented JSONL format and reopening that file makes Pi append to it from then on.
 * Like Pi, this creates the file exclusively; a failure removes it, so that Pi can still create it.
 * Does nothing for an in-memory session or a file that already exists.
 */
function persistSession(sessionManager: SessionManager): void {
	const file = sessionManager.getSessionFile();
	if (!file || existsSync(file)) return;
	const entries = [sessionManager.getHeader(), ...sessionManager.getEntries()];
	mkdirSync(dirname(file), { recursive: true });
	const descriptor = openSync(file, "wx");
	try {
		writeFileSync(descriptor, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
		sessionManager.setSessionFile(file);
	} catch (error) {
		rmSync(file, { force: true });
		throw error;
	} finally {
		closeSync(descriptor);
	}
}

/** Register the `/handoff [focus]` slash command. */
export function registerHandoff(pi: ExtensionAPI): void {
	pi.registerCommand("handoff", {
		description: "Draft an editable handoff brief and start a fresh session seeded with it",
		handler: async (args, ctx) => {
			if (isChildSession(pi)) return;
			const focus = args.trim();
			const { brief, provenance, spine } = await draftHandoffBrief(pi, ctx, focus);

			let approved: string | undefined = brief;
			if (ctx.hasUI) {
				approved = await confirmBriefInOverlay(ctx, brief);
			}
			if (approved === undefined) {
				ctx.ui.notify("handoff cancelled", "info");
				return;
			}
			const finalBrief = ensureProvenance(approved, provenance);
			let seeded: SessionManager | undefined;
			const result = await ctx.newSession({
				parentSession: provenance.sessionFile,
				setup: async (sessionManager) => {
					seeded = sessionManager;
					if (spine.steps?.some((s) => s.status !== "done" && s.status !== "skipped")) {
						sessionManager.appendCustomEntry("pi-steps-state", {
							version: 1,
							steps: spine.steps.map((s) => ({ title: s.title, status: s.status })),
							updatedAt: Date.now(),
						});
					}
				},
				withSession: async (nextCtx) => {
					await nextCtx.sendMessage(
						{
							customType: HANDOFF_MESSAGE_TYPE,
							content: finalBrief,
							display: true,
							details: {
								sourceSessionId: provenance.sessionId,
								sourceSessionFile: provenance.sessionFile,
								...(focus ? { focus } : {}),
							},
						},
						{ triggerTurn: false },
					);
					try {
						// `setup` always precedes `withSession`.
						persistSession(seeded as SessionManager);
					} catch (error) {
						// `pi` is stale after the session replacement.
						notifyDiagnostic(nextCtx, `handoff is not saved yet: ${String(error)}`, "warning");
					}
				},
			});
			if (result.cancelled) {
				ctx.ui.notify("handoff cancelled", "info");
			}
		},
	});
}
