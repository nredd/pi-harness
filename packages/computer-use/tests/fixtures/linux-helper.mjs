// Shared `LinuxHelperClient` fixture: a freshly imported `src/platform/linux/helper.ts` whose `spawn` yields fake
// children served by one Linux protocol engine. Callers reset the mock in their own `afterEach`
// (`vi.doUnmock("node:child_process")`, `vi.resetModules()`). No helper binary or X server runs.
import { vi } from "vitest";
import { createFakeChild, createFakeSpawn, createHelperEngine } from "../../test/support/fake-helper.mjs";

/** Start fake children without installation for tests of disconnect handling. */
export function mockInstalled(client) {
	let starting;
	vi.spyOn(client, "ensureInstalled").mockImplementation(async () => {
		if (
			client.child &&
			client.child === client.validatedChild &&
			client.child.exitCode === null &&
			!client.child.killed
		)
			return;
		starting ??= client
			.startProcess()
			.then((child) => {
				client.validatedChild = child;
			})
			.finally(() => {
				starting = undefined;
			});
		await starting;
	});
}

/**
 * Import the Linux helper module against a fake `spawn` and build a client whose install check always passes.
 * `script(children)` returns the engine handlers; every spawn yields a fresh fake child, collected in `children`.
 */
export async function linuxHelperClient(script) {
	const children = [];
	const engine = createHelperEngine({ profile: "envelope", protocolVersion: 11, platform: "Linux" });
	Object.assign(engine.handlers, script(children));
	const spawn = createFakeSpawn({
		"*": () => {
			const child = createFakeChild({ engine });
			children.push(child);
			return child;
		},
	});
	vi.resetModules();
	vi.doMock("node:child_process", async (original) => ({ ...(await original()), spawn }));
	const helper = await import("../../src/platform/linux/helper.ts");
	// Report every feature the client requires, so `diagnostics` passes `assertLinuxHelperFeatures`.
	engine.diagnostics.features = [...helper.LINUX_REQUIRED_HELPER_FEATURES];
	const client = new helper.LinuxHelperClient({ helperPath: "/nonexistent/linux-bridge" });
	mockInstalled(client);
	return { client, children, spawn, helper };
}
