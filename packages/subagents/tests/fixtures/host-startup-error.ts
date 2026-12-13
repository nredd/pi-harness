/** Stock Pi exports no `ExtensionStartupError`; stand in for the class a host that has it supplies. */
import { vi } from "vitest";
import * as startupError from "../../src/startup-error.ts";

export class HostStartupError extends Error {
	override name = "ExtensionStartupError";
}

/** Make `hostStartupErrorClass()` return the stand-in until mocks are restored. */
export function provideHostStartupError(): void {
	vi.spyOn(startupError, "hostStartupErrorClass").mockReturnValue(HostStartupError);
}
