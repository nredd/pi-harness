import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { findAvailableImplementationModel, snapshotAvailableImplementationModels } from "./implementation-models.ts";
import type { FreshPlanModel } from "./plan-action-menus.ts";
import type { PlanExportDestination } from "./plan-export.ts";
import type { MenuLifecycle } from "./presentation.ts";
import {
	configuredImplementationModel,
	configuredImplementationThinkingLevel,
	type PlanModeFixedThinkingLevel,
	type PlanModeSettings,
} from "./settings.ts";
import type { ImplementationRuntimeSelection } from "./state.ts";

type InteractiveUi = typeof import("./interactive-ui.ts");

/**
 * Status line above the selector an RPC host gets from `/plan` on a ready plan. One short line:
 * the allowed-tool list would wrap to a block above the actions, and that host can open
 * `/plan settings`, which lists it.
 */
export const READY_SELECTOR_STATUS = "Plan ready. /plan settings lists the allowed tools.";

/** What `/plan` presents in Plan mode, current on the terms of whoever owns the plan's identity. */
interface PlanPresentation {
	/** A plan is ready: its chooser opens. Otherwise the planning menu does. */
	ready: boolean;
	isCurrent(): boolean;
	/** Retires the presentation once its menu has closed. */
	release(): void;
}

interface PlanActionControllerOptions {
	loadInteractiveUi(): Promise<InteractiveUi>;
	/** Presents the plan as it stands; the one answer to which entry opens and how long it is current. */
	armPresentation(): PlanPresentation;
	captureLifecycle(): MenuLifecycle;
	statusText(): string;
	getThinkingLevel(): PlanModeFixedThinkingLevel | undefined;
	/** What Start fresh's "same as plan" runs on; the pre-Plan model while a Plan model is applied. */
	getFreshPlanModel(ctx: ExtensionContext): FreshPlanModel;
	getSettings(): PlanModeSettings;
	implementationOutcome(): string;
	getExportDestination(ctx: ExtensionContext): PlanExportDestination;
	show(ctx: ExtensionContext): void | Promise<void>;
	/** Edits the ready or saved plan; `isCurrent` is the opening menu's lifecycle. */
	edit(ctx: ExtensionContext, isCurrent: () => boolean): Promise<void>;
	finalize(ctx: ExtensionContext): void;
	implementHere(ctx: ExtensionContext): void | Promise<void>;
	implementFresh(
		ctx: ExtensionContext,
		isCurrent: () => boolean,
		runtime: ImplementationRuntimeSelection | undefined,
	): void | Promise<void>;
	exportPlan(ctx: ExtensionContext, path: string, signal: AbortSignal, isCurrent: () => boolean): Promise<boolean>;
	settings(ctx: ExtensionContext, signal: AbortSignal, isCurrent: () => boolean): Promise<boolean>;
	save(ctx: ExtensionContext): void;
	stay(ctx: ExtensionContext): void;
	exitReady(ctx: ExtensionContext): void;
	clearSaved(ctx: ExtensionContext): void;
}

export function createPlanActionController(options: PlanActionControllerOptions) {
	const configuredDefaults = (): ImplementationRuntimeSelection => {
		const settings = options.getSettings();
		const model = configuredImplementationModel(settings);
		const thinkingLevel = configuredImplementationThinkingLevel(settings);
		return {
			...(model ? { model: { ...model } } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		};
	};
	const effectiveDefaults = (ctx: ExtensionContext): ImplementationRuntimeSelection => {
		const configured = configuredDefaults();
		const availableModel = findAvailableImplementationModel(
			snapshotAvailableImplementationModels(ctx),
			configured.model,
		);
		if (configured.model && !availableModel) {
			ctx.ui.notify("The configured fresh implementation model is unavailable; using the planning model.", "warning");
		}
		const planModel = options.getFreshPlanModel(ctx).model;
		const model = availableModel ? { provider: availableModel.provider, modelId: availableModel.id } : planModel;
		const thinkingLevel = configured.thinkingLevel ?? options.getThinkingLevel();
		return {
			...(model ? { model } : {}),
			...(thinkingLevel ? { thinkingLevel } : {}),
		};
	};
	const freshAction = (
		ctx: ExtensionContext,
		menuIsCurrent: () => boolean,
		signal: AbortSignal,
		runtime: ImplementationRuntimeSelection | undefined,
	) => {
		if (signal.aborted) return;
		const isCurrent = () => menuIsCurrent() && !signal.aborted;
		return options.implementFresh(ctx, isCurrent, runtime);
	};

	let readyPresentation: AbortController | undefined;
	const showReady = async (ctx: ExtensionContext, readyIsCurrent: () => boolean, statusText?: string) => {
		if (!ctx.hasUI) return;
		readyPresentation?.abort();
		const presentation = new AbortController();
		readyPresentation = presentation;
		const captured = options.captureLifecycle();
		const lifecycle = { ...captured, signal: AbortSignal.any([captured.signal, presentation.signal]) };
		const isCurrent = () => !presentation.signal.aborted && lifecycle.isCurrent() && readyIsCurrent();
		if (!isCurrent() || lifecycle.signal.aborted) return;
		const ui = await options.loadInteractiveUi();
		if (!isCurrent() || lifecycle.signal.aborted) return;
		await ui.showReadyPlanMenu(ctx, {
			...(statusText === undefined ? {} : { statusText }),
			planThinkingLevel: options.getThinkingLevel(),
			planModel: options.getFreshPlanModel(ctx),
			implementationDefaults: configuredDefaults(),
			implementationOutcome: options.implementationOutcome,
			getExportDestination: () => options.getExportDestination(ctx),
			signal: lifecycle.signal,
			isCurrent,
			show: () => options.show(ctx),
			edit: () => options.edit(ctx, isCurrent),
			implementHere: () => options.implementHere(ctx),
			implementFresh: (runtime, signal) => freshAction(ctx, isCurrent, signal, runtime),
			exportPlan: (path, signal) => options.exportPlan(ctx, path, signal, isCurrent),
			save: () => options.save(ctx),
			stay: () => options.stay(ctx),
			exit: () => options.exitReady(ctx),
		});
	};

	return {
		async showSaved(ctx: ExtensionContext) {
			const lifecycle = options.captureLifecycle();
			if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
			const ui = await options.loadInteractiveUi();
			if (!lifecycle.isCurrent() || lifecycle.signal.aborted) return;
			await ui.showSavedPlanMenu(ctx, {
				statusText: options.statusText(),
				implementationOutcome: options.implementationOutcome,
				getExportDestination: () => options.getExportDestination(ctx),
				signal: lifecycle.signal,
				isCurrent: lifecycle.isCurrent,
				show: () => options.show(ctx),
				edit: () => options.edit(ctx, lifecycle.isCurrent),
				implementHere: () => options.implementHere(ctx),
				implementFresh: (signal) => freshAction(ctx, lifecycle.isCurrent, signal, effectiveDefaults(ctx)),
				exportPlan: (path, signal) => options.exportPlan(ctx, path, signal, lifecycle.isCurrent),
				settings: (signal) => options.settings(ctx, signal, lifecycle.isCurrent),
				clear: () => options.clearSaved(ctx),
			});
		},
		showReady,
		async showCurrent(ctx: ExtensionContext) {
			if (!ctx.hasUI) {
				ctx.ui.notify(options.statusText(), "info");
				return;
			}
			const presentation = options.armPresentation();
			try {
				// A ready plan reopens what its proposal opened: the chooser, or the selector of the same
				// actions on a host that cannot draw it (RPC), there under its status line.
				if (presentation.ready) {
					await showReady(ctx, presentation.isCurrent, READY_SELECTOR_STATUS);
					return;
				}
				const lifecycle = options.captureLifecycle();
				const isCurrent = () => lifecycle.isCurrent() && presentation.isCurrent();
				if (!isCurrent() || lifecycle.signal.aborted) return;
				const ui = await options.loadInteractiveUi();
				if (!isCurrent() || lifecycle.signal.aborted) return;
				await ui.showPlanModeMenu(ctx, {
					statusText: options.statusText(),
					signal: lifecycle.signal,
					isCurrent,
					finalize: () => options.finalize(ctx),
					stay: () => options.stay(ctx),
					exit: () => options.exitReady(ctx),
				});
			} finally {
				presentation.release();
			}
		},
	};
}
