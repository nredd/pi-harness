import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { INSPECTOR_TABS_EVENT, type InspectorHandle, type InspectorReport, openInspector } from "./inspector-client.ts";
import { InspectorView } from "./inspector-view.ts";

const active = new WeakMap<ExtensionAPI, InspectorHandle>();

/** Close the local fallback when its owning session shuts down. */
export function closeRouterInspector(pi: ExtensionAPI): void {
	active.get(pi)?.close();
}

/** Use the shared inspector when available, otherwise mount the same view locally in the interactive TUI. */
export function openRouterInspector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	report: InspectorReport,
): InspectorHandle | undefined {
	if (ctx.hasUI && ctx.mode === "tui") active.get(pi)?.close();
	let tabsSupported = report.tabs === undefined || ctx.mode !== "tui";
	if (!tabsSupported && ctx.hasUI && ctx.mode === "tui")
		pi.events.emit(INSPECTOR_TABS_EVENT, {
			claim: () => {
				tabsSupported = true;
			},
		});
	const shared = tabsSupported ? openInspector(pi, ctx, report) : undefined;
	if (shared && ctx.mode === "tui") {
		ctx.ui.setStatus?.("subscription-router-inspector", undefined);
		active.set(pi, shared);
		void shared.closed.then(
			() => {
				if (active.get(pi) === shared) active.delete(pi);
			},
			() => {
				if (active.get(pi) === shared) active.delete(pi);
			},
		);
	}
	if (shared || !ctx.hasUI || ctx.mode !== "tui") return shared;
	const state = { report: { ...report, copyText: report.copyText ?? report.body } };
	let done: (() => void) | undefined;
	let requestRender: (() => void) | undefined;
	let isClosed = false;
	let failure: (() => void) | undefined;
	const closed = ctx.ui
		.custom<void>(
			(tui, theme, _keys, finish) => {
				if (!isClosed) ctx.ui.setStatus?.("subscription-router-inspector", undefined);
				done = finish;
				requestRender = () => tui.requestRender();
				if (isClosed) queueMicrotask(finish);
				return new InspectorView({
					state,
					theme,
					rows: () => tui.terminal.rows,
					requestRender,
					onClose: () => {
						isClosed = true;
						finish();
					},
					onCopy: copyToClipboard,
				});
			},
			{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
		)
		.catch(() => {
			if (!isClosed && active.get(pi) === handle) failure?.();
		})
		.then(() => {
			isClosed = true;
			if (active.get(pi) === handle) active.delete(pi);
		});
	const handle: InspectorHandle = {
		closed,
		update(next) {
			if (isClosed) return;
			state.report = { ...state.report, ...next };
			requestRender?.();
		},
		close() {
			if (isClosed) return;
			isClosed = true;
			done?.();
		},
		onFailure(handler) {
			failure = handler;
		},
	};
	active.set(pi, handle);
	return handle;
}
