// Guard hooks for the stock-Pi smoke extension, kept free of Pi imports so they are unit-testable. Every `act_ui`
// batch is checked before and after; the first failed check LATCHES, like `createInputGuard`, so no later
// `act_ui` call can send input once ownership of the display is in doubt.

/**
 * Build the `tool_call` and `tool_result` handlers around one ownership probe.
 * @param {() => Promise<void>} guard Ownership probe; rejects when the owned Xvfb cannot be proven.
 * @param {(record: object) => void} log Record sink.
 * @param {(event: object) => string} textOf Flatten a tool result into text.
 * @returns {{ onToolCall: Function, onToolResult: Function }} Handlers for the extension API.
 * @throws {never} Construction cannot fail.
 */
export function createSmokeHooks(guard, log, textOf) {
	let latched = false;
	return {
		/**
		 * Block an `act_ui` call unless the display is provably owned and no check has failed before.
		 * @param {{ toolName: string }} event Pi tool call event.
		 * @returns {Promise<{ block: true, reason: string } | undefined>} A block verdict, or nothing to allow.
		 * @throws {never} Probe failures become block verdicts.
		 */
		async onToolCall(event) {
			if (event.toolName !== "act_ui") return undefined;
			if (latched) {
				log({ guard: "refused", message: "input is disabled after an earlier failed check" });
				return { block: true, reason: "input is disabled after an earlier failed check" };
			}
			try {
				await guard();
				log({ guard: "before", tool: event.toolName });
				return undefined;
			} catch (error) {
				latched = true;
				log({ guard: "refused", message: error.message });
				return { block: true, reason: error.message };
			}
		},
		/**
		 * Record a tool result; after an `act_ui` batch re-check ownership and latch on failure.
		 * @param {{ toolName: string, isError: boolean, content: object[], details?: unknown }} event Pi event.
		 * @returns {Promise<void>} Completion of the record.
		 * @throws {never} Probe failures are recorded and latch.
		 */
		async onToolResult(event) {
			const record = {
				tool: event.toolName,
				isError: event.isError,
				text: textOf(event),
				images: event.content.filter((part) => part.type === "image").length,
				details: event.details,
			};
			if (event.toolName === "act_ui") {
				try {
					await guard();
					record.guardAfter = true;
				} catch (error) {
					latched = true;
					record.guardAfter = error.message;
				}
			}
			log(record);
		},
	};
}
