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

export interface ImplementationContextResult {
	messages: unknown[];
	clearActiveImplementationId?: string;
}

export interface ImplementationRetentionCoordinator {
	restore(activeImplementation: ActiveImplementationPlan | undefined): void;
	transformContext(messages: unknown[], state: PlanModeState): ImplementationContextResult;
	implementationSettled(activeImplementation: ActiveImplementationPlan | undefined): string | undefined;
	reset(): void;
}

export function createImplementationRetentionCoordinator(): ImplementationRetentionCoordinator {
	let implementationWithDeliveredContext: string | undefined;
	let restoredImplementationAwaitingContext: string | undefined;

	return {
		restore(activeImplementation) {
			restoredImplementationAwaitingContext =
				activeImplementation && activeImplementation.retention !== "keep" ? activeImplementation.id : undefined;
		},
		transformContext(messages, state) {
			// Nothing else is left out: what a request held stays, also once a plan is cleared or superseded.
			const history = messages.filter((message) => !messageContainsLegacyPlanModeArtifact(message));
			const activeImplementation = state.enabled ? undefined : state.activeImplementation;
			if (!activeImplementation) return { messages: history };

			const contextualMessages = injectActiveImplementationContext(history, activeImplementation);
			// A busy /plan implement queues its handoff behind an older run. Do not arm cleanup
			// until that exact handoff reaches context; a restored session has no older run to drain.
			const deliveredCurrentHandoff =
				restoredImplementationAwaitingContext === activeImplementation.id ||
				history.some((message) =>
					messageContainsExactPlanModeImplementationHandoff(message, activeImplementation.plan),
				);
			if (!deliveredCurrentHandoff) return { messages: contextualMessages };
			restoredImplementationAwaitingContext = undefined;

			if (activeImplementation.retention === "clear-after-first-run") {
				implementationWithDeliveredContext = activeImplementation.id;
			}
			return {
				messages: contextualMessages,
				clearActiveImplementationId:
					activeImplementation.retention === "clear-on-start" ? activeImplementation.id : undefined,
			};
		},
		implementationSettled(activeImplementation) {
			if (
				activeImplementation?.retention !== "clear-after-first-run" ||
				implementationWithDeliveredContext !== activeImplementation.id
			) {
				return undefined;
			}
			implementationWithDeliveredContext = undefined;
			return activeImplementation.id;
		},
		reset() {
			implementationWithDeliveredContext = undefined;
			restoredImplementationAwaitingContext = undefined;
		},
	};
}
