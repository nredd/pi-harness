/** Interactive report output: the transient inspector when one claims it, else the unchanged `ctx.ui.notify`. */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openInspector } from "./inspector-client.ts";

/** Open `body` as a report titled `title`; fall back to `notify(body, "info")` when no inspector claims it. */
export function report(pi: ExtensionAPI, ctx: ExtensionContext, title: string, body: string): void {
	if (!openInspector(pi, ctx, { title, body })) ctx.ui.notify(body, "info");
}
