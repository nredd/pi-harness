/** `/context`: what fills the context window. Nothing of it reaches the session or the model. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { KitConfig } from "../config.ts";
import { report } from "../report.ts";
import { captureContext } from "./capture.ts";
import { formatContext } from "./text.ts";
import { openContextView } from "./view.ts";

const USAGE = "usage: /context [--json]";
const JSON_FLAG = "--json";

/** Register the capture of each request and the command that reports on the last one. */
export function register(pi: ExtensionAPI, config: KitConfig): void {
	const live = captureContext(pi, config);
	const show = async (ctx: ExtensionContext) => {
		const opened = await openContextView(pi, ctx, {
			getReport: () => live.report(ctx),
			subscribe: (listener) => live.onChange((now) => listener(live.report(now))),
		});
		if (!opened) report(pi, ctx, "Context", formatContext(live.report(ctx)));
	};

	pi.registerCommand("context", {
		description: "Show what fills the context window: /context [--json]",
		getArgumentCompletions: (prefix) =>
			JSON_FLAG.startsWith(prefix) ? [{ value: JSON_FLAG, label: JSON_FLAG }] : null,
		handler: async (args, ctx) => {
			const flag = args.trim();
			if (flag === "") await show(ctx);
			else if (flag === JSON_FLAG) report(pi, ctx, "Context", JSON.stringify(live.report(ctx)));
			else report(pi, ctx, "Context", USAGE, "warning");
		},
	});
}
