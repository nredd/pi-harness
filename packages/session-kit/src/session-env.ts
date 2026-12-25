/** The environment of the commands a session starts. */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

/**
 * What Pi's `bash` tool puts into a command's environment about its session. Values this process inherited
 * describe the session that started it, so they never pass through.
 *
 * @param ctx - Context of the session that runs the command.
 * @returns This process's environment with that session's `PI_*` variables.
 */
export function sessionEnv(ctx: ExtensionContext): NodeJS.ProcessEnv {
	const { PI_SESSION_ID, PI_SESSION_FILE, PI_PROVIDER, PI_MODEL, PI_REASONING_LEVEL, ...env } = process.env;
	const file = ctx.sessionManager.getSessionFile();
	return {
		...env,
		PI_SESSION_ID: ctx.sessionManager.getSessionId(),
		...(file ? { PI_SESSION_FILE: file } : {}),
		...(ctx.model ? { PI_PROVIDER: ctx.model.provider, PI_MODEL: ctx.model.id } : {}),
		...(ctx.thinkingLevel ? { PI_REASONING_LEVEL: ctx.thinkingLevel } : {}),
	};
}
