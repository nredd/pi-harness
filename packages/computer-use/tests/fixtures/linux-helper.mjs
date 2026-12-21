// Shared `LinuxHelperClient` fixture: a freshly imported `src/platform/linux/helper.ts` whose `spawn` yields fake
// children served by one Linux protocol engine. Callers reset the mock in their own `afterEach`
// (`vi.doUnmock("node:child_process")`, `vi.resetModules()`). No helper binary or X server runs.
import { vi } from "vitest";
import { createFakeChild, createFakeSpawn, createHelperEngine } from "../support/fake-helper.mjs";

/**
 * The private `LinuxHelperClient` members the fixture drives; the production class keeps them private.
 * @typedef {{
 *   child?: import("node:child_process").ChildProcess;
 *   validatedChild?: import("node:child_process").ChildProcess;
 *   startProcess(): Promise<import("node:child_process").ChildProcess>;
 *   ensureInstalled(): Promise<void>;
 * }} InstallableClient
 */

/**
 * Start fake children without installation for tests of disconnect handling.
 * @param {object} target A `LinuxHelperClient`.
 * @returns {void}
 */
export function mockInstalled(target) {
	const client = /** @type {InstallableClient} */ (target);
	/** @type {Promise<void> | undefined} */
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
 * @param {(children: import("../support/fake-helper.mjs").FakeChild[]) => Record<string, import("../support/fake-helper.mjs").HelperHandler>} script Handler factory.
 * @returns {Promise<{ client: InstanceType<typeof import("../../src/platform/linux/helper.ts").LinuxHelperClient>; children: import("../support/fake-helper.mjs").FakeChild[]; spawn: import("../support/fake-helper.mjs").FakeSpawn; helper: typeof import("../../src/platform/linux/helper.ts") }>} The client and its doubles.
 */
export async function linuxHelperClient(script) {
	/** @type {import("../support/fake-helper.mjs").FakeChild[]} */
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
