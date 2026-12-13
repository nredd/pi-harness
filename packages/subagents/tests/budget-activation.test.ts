/** Incompatible reloads refuse the whole bind, before registering any usable surface. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import subagentsExtension from "../src/index.ts";

const key = Symbol.for("pi-subagents:process-budget");
const globals = globalThis as Record<symbol, unknown>;
const previous = globals[key];
afterEach(() => {
	vi.restoreAllMocks();
	if (previous === undefined) delete globals[key];
	else globals[key] = previous;
});

it("refuses an incompatible reload before registering anything", () => {
	const predecessor = { version: -1, survivor: "must not be replaced" };
	globals[key] = predecessor;
	const pi = {
		on: vi.fn(),
		registerMessageRenderer: vi.fn(),
		registerEntryRenderer: vi.fn(),
		registerFlag: vi.fn(),
		registerTool: vi.fn(),
		registerCommand: vi.fn(),
		events: { on: vi.fn(), emit: vi.fn() },
	};

	// A factory throw is only a load warning on the host, but it lands before any
	// tool, command, handler or manager exists, so nothing half-loads.
	expect(() => subagentsExtension(pi as unknown as ExtensionAPI)).toThrow(/Incompatible process budget.*Restart pi/);
	for (const register of [
		pi.on,
		pi.registerMessageRenderer,
		pi.registerEntryRenderer,
		pi.registerFlag,
		pi.registerTool,
		pi.registerCommand,
		pi.events.on,
		pi.events.emit,
	]) {
		expect(register).not.toHaveBeenCalled();
	}
	expect(globals[key]).toBe(predecessor);
});
