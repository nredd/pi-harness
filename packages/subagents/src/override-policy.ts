/** One trusted-UI approval for each launch that passes `model` or `thinking` (#2120). Nothing is kept to replay. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Clock } from "./clock.ts";
import { passed } from "./invocation-config.ts";
import { type ModelSelection, type ModelSelectionRequest, selectModel } from "./model-selection.ts";
import type { AgentRecord } from "./types.ts";

/** The remedy for a quota block on an approved launch, which is never queued. */
export const QUOTA_OVERRIDE = "it can't be queued for a quota reset";

/** The one refusal every path returns, naming the fields and the remedy. */
export function overrideRefusal(fields: string[], reason: string): string {
	return `Agent ${[fields.join(" and "), "override"].filter(Boolean).join(" ")} refused: ${reason}. Start a new agent, without model or thinking if normal routing is allowed. Otherwise keep the slot PENDING.`;
}

/** What the record of an approved launch carries. */
export interface Override {
	/** Such a run can't be continued once finished. */
	overridden: true;
	/** With a one-off `model`: what unconfigured descendants inherit instead, or `null` for nothing safe. */
	baselineModel?: AgentRecord["baselineModel"];
}

/** One per manager. Only the root activation binds the UI, never a child or RPC context. */
export class OverridePolicy {
	readonly enabled: boolean;
	private readonly clock: Clock;
	private root?: ExtensionContext;
	private readonly pending = new Set<AbortController>();
	private dialogs: Promise<unknown> = Promise.resolve();

	constructor(enabled: boolean, clock: Clock) {
		this.enabled = enabled;
		this.clock = clock;
	}

	/** A session change or shutdown cancels open questions; an unbound policy refuses. */
	bind(ctx?: ExtensionContext): void {
		for (const question of this.pending) question.abort();
		this.root = ctx;
	}

	/** The fields that need approval: those explicitly passed. Blank is unset (`passed`); `thinking: "off"` is a request. */
	needed({ model, thinking }: { model?: unknown; thinking?: unknown }): string[] {
		if (!this.enabled) return [];
		return Object.entries({ model, thinking }).flatMap(([field, value]) => (passed(value) ? [field] : []));
	}

	/**
	 * Ask the owner about this call, before any admission. Call it only when `needed` names a
	 * field, so an ordinary launch keeps its timing. Throws the refusal.
	 */
	async approve(
		{
			caller,
			prompt,
			selection,
			route,
		}: { caller: string; prompt: string; selection: ModelSelection; route: ModelSelectionRequest },
		params: { model?: string; thinking?: string },
		signal?: AbortSignal,
	): Promise<Override> {
		const fields = this.needed(params);
		const root = this.root;
		if (!root?.hasUI) throw new Error(overrideRefusal(fields, "no trusted root UI"));
		const without = fields.includes("model") ? selectModel({ ...route, paramModel: undefined }) : undefined;
		const { model } = selection;
		// The assignment goes first: Pi doesn't scroll a title, so the decision fields stay by the choices.
		const title = `Agent override (one launch)\n${JSON.stringify({
			assignment:
				prompt.length > 400 ? `${prompt.slice(0, 400)} [truncated, ${prompt.length - 400} more characters]` : prompt,
			caller,
			target: route.agentType,
			route: selection.tierBinding ?? (model ? `${model.provider}/${model.id}` : "session default"),
			model: passed(params.model) ?? null,
			thinking: passed(params.thinking) ?? null,
		})}`;
		if ((await this.ask(root, title, signal)) !== "Approve once")
			throw new Error(overrideRefusal(fields, "denied, cancelled or timed out"));
		selection.noFallback = true;
		return {
			overridden: true,
			...(without === undefined ? {} : { baselineModel: (typeof without !== "string" && without.model) || null }),
		};
	}

	/** One dialog at a time. Cancel, rebind or a minute without an answer ends the question. */
	private async ask(root: ExtensionContext, title: string, signal?: AbortSignal): Promise<string | undefined> {
		const question = new AbortController();
		const aborted = new Promise<undefined>((resolve) =>
			question.signal.addEventListener("abort", () => resolve(undefined), { once: true }),
		);
		const cancel = () => question.abort();
		signal?.addEventListener("abort", cancel, { once: true });
		if (signal?.aborted) cancel();
		this.pending.add(question);
		// A cancelled waiter must not let its successor overtake a dialog still on screen.
		const answer = this.dialogs.then(async () => {
			if (question.signal.aborted) return undefined;
			const timer = this.clock.setTimeout(cancel, 60_000);
			try {
				const choices = ["Deny", "Approve once"];
				return await Promise.race([
					aborted,
					root.ui.select(title, choices, { signal: question.signal, blockedKind: "permission" }),
				]);
			} catch {
				return undefined;
			} finally {
				timer.cancel();
			}
		});
		this.dialogs = answer;
		const choice = await Promise.race([aborted, answer]);
		signal?.removeEventListener("abort", cancel);
		this.pending.delete(question);
		return question.signal.aborted ? undefined : choice;
	}

	/** An approval is spent with its run, so the finished conversation can't be continued. */
	continuationRefusal(run: { overridden?: boolean }): string | undefined {
		return this.enabled && run.overridden
			? overrideRefusal(["model or thinking"], "an overridden run can't be continued")
			: undefined;
	}
}
