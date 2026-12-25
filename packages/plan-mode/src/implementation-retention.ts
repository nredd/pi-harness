import {
	injectActiveImplementationContext,
	messageContainsExactPlanModeImplementationHandoff,
	messageContainsLegacyPlanModeArtifact,
} from "./message-transform.ts";
import type { ImplementationPlanRetention } from "./settings.ts";
import type { ActiveImplementationPlan, PlanModeState } from "./state.ts";

export function retentionLabel(retention: ImplementationPlanRetention) {
	return {
		"clear-on-start": "Off — conversation history only",
		"clear-after-first-run": "Through first implementation run",
		keep: "Until manually cleared",
	}[retention];
}

export function implementationRetentionPreview(retention: ImplementationPlanRetention) {
	return {
		"clear-on-start": "Plan reinjection: Off; use conversation history only.",
		"clear-after-first-run": "Plan reinjection: Through the first implementation run.",
		keep: "Plan reinjection: Until /plan exit.",
	}[retention];
}

export interface ImplementationRetentionCoordinator {
	restore(activeImplementation: ActiveImplementationPlan | undefined): void;
	/** The history to send, with a guaranteed plan put back if nothing shows it. */
	transformContext(messages: unknown[], state: PlanModeState): unknown[];
	/**
	 * Whether a settled run ended the guarantee for the first one. Esc and provider errors don't finish a run, and
	 * `/plan auto` goes on after one settles, e.g. when a background worker reports, until its steps are all done.
	 */
	implementationSettled(
		activeImplementation: ActiveImplementationPlan | undefined,
		run: { finished: boolean; auto: boolean },
	): boolean;
	reset(): void;
}

export function createImplementationRetentionCoordinator(): ImplementationRetentionCoordinator {
	let implementationWithDeliveredContext: string | undefined;
	let restoredImplementationAwaitingContext: string | undefined;

	return {
		restore(activeImplementation) {
			restoredImplementationAwaitingContext =
				activeImplementation?.retention === "clear-after-first-run" ? activeImplementation.id : undefined;
		},
		transformContext(messages, state) {
			// Nothing else is left out: what a request held stays, also once a plan is cleared or superseded.
			const history = messages.filter((message) => !messageContainsLegacyPlanModeArtifact(message));
			// Plan mode only holds one during an `/plan auto` review, where it is still guaranteed.
			const { activeImplementation } = state;
			if (!activeImplementation) return history;

			const contextualMessages = injectActiveImplementationContext(history, activeImplementation);
			// A busy /plan implement queues its handoff behind an older run. Do not arm cleanup
			// until that exact handoff reaches context; a restored session has no older run to drain.
			const deliveredCurrentHandoff =
				restoredImplementationAwaitingContext === activeImplementation.id ||
				history.some((message) =>
					messageContainsExactPlanModeImplementationHandoff(message, activeImplementation.plan),
				);
			if (!deliveredCurrentHandoff) return contextualMessages;
			restoredImplementationAwaitingContext = undefined;

			if (activeImplementation.retention === "clear-after-first-run") {
				implementationWithDeliveredContext = activeImplementation.id;
			}
			return contextualMessages;
		},
		implementationSettled(activeImplementation, { finished, auto }) {
			if (
				!finished ||
				auto ||
				activeImplementation?.retention !== "clear-after-first-run" ||
				implementationWithDeliveredContext !== activeImplementation.id
			) {
				return false;
			}
			implementationWithDeliveredContext = undefined;
			return true;
		},
		reset() {
			implementationWithDeliveredContext = undefined;
			restoredImplementationAwaitingContext = undefined;
		},
	};
}
