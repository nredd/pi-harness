/**
 * Session ergonomics commands: `/btw <question>` and `/handoff [focus]`.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerChildIdentity } from "../child.ts";
import { registerBtw } from "./btw.ts";
import { registerHandoff } from "./handoff.ts";

/** Register `/btw` and `/handoff` commands on the extension API. */
export function register(pi: ExtensionAPI): void {
	registerChildIdentity(pi);
	registerBtw(pi);
	registerHandoff(pi);
}
