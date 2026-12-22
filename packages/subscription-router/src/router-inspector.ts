import { copyToClipboard, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type InspectorHandle, type InspectorReport, openInspector } from "./inspector-client.ts";
import { InspectorView } from "./inspector-view.ts";

/** Use the shared inspector when available, otherwise mount the same view locally in the interactive TUI. */
export function openRouterInspector(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	report: InspectorReport,
): InspectorHandle | undefined {
	const shared = openInspector(pi, ctx, report);
	if (shared || !ctx.hasUI || ctx.mode !== "tui") return shared;
	const state = { report: { ...report, copyText: report.copyText ?? report.body } };
	let done: (() => void) | undefined;
	let requestRender: (() => void) | undefined;
	let closedBeforeMount = false;
	let failure: (() => void) | undefined;
	const closed = ctx.ui
		.custom<void>(
			(tui, theme, _keys, finish) => {
				done = finish;
				requestRender = () => tui.requestRender();
				if (closedBeforeMount) queueMicrotask(finish);
				return new InspectorView({
					state,
					theme,
					rows: () => tui.terminal.rows,
					requestRender,
					onClose: finish,
					onCopy: copyToClipboard,
				});
			},
			{ overlay: true, overlayOptions: { anchor: "top-left", width: "100%", maxHeight: "100%", margin: 0 } },
		)
		.catch(() => {
			failure?.();
		})
		.then(() => {});
	return {
		closed,
		update(next) {
			state.report = { ...state.report, ...next };
			requestRender?.();
		},
		close() {
			closedBeforeMount = true;
			done?.();
		},
		onFailure(handler) {
			failure = handler;
		},
	};
}
