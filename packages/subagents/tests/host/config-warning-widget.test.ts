/** Startup config warnings live in one widget on the stock TUI, not in the transcript. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { expect, test, vi } from "vitest";
import { createSubagentsExtension } from "../../src/index.ts";
import { isolateStackHome } from "./support.ts";

test("settings and agent-file warnings share one widget until a save, reload or new session fixes them", async () => {
	const home = isolateStackHome();
	const cwd = join(home.root, "repo");
	// An unrelated agent path containing the entire project settings path as a prefix.
	const sandboxParent = join(cwd, ".pi", "subagents.json-agent-dir");
	mkdirSync(sandboxParent, { recursive: true });
	const sandbox = sandboxAgentDir(sandboxParent);
	const agents = join(sandbox.dir, "agents");
	mkdirSync(agents, { recursive: true });
	const settings = join(cwd, ".pi", "subagents.json");
	writeFileSync(settings, '{"modelTiers":42}');
	const broken = join(agents, "broken.md");
	writeFileSync(broken, "---\nname: [unclosed\n---\nbody\n");
	const prevCwd = process.cwd();
	process.chdir(cwd);
	const host = await createInteractiveHarness({
		cwd,
		agentSandbox: sandbox,
		columns: 140,
		rows: 60,
		allowNewSession: true,
		extensionFactories: [createSubagentsExtension()],
	});
	const screen = () => host.viewport().join("\n");
	const counts = () => ["Ignoring modelTiers:", "Skipping agent file"].map((t) => screen().split(t).length - 1);
	const select = async (label: string) => {
		await vi.waitFor(async () => {
			await host.settle();
			if (
				screen()
					.split("\n")
					.some((row) => row.includes("→") && row.includes(label))
			)
				return;
			host.input("\x1b[B");
			throw new Error(`not selected: ${label}\n${screen()}`);
		});
		host.input("\r");
	};
	const saveSetting = async () => {
		const menu = host.submit("/agents");
		await select("Settings");
		await select("Show cost");
		await vi.waitFor(async () => {
			await host.settle();
			expect(screen()).toContain("Cost display");
		});
		host.input("\x1b");
		await vi.waitFor(async () => {
			await host.settle();
			expect(screen()).not.toContain("Show cost");
		});
		host.input("\x1b");
		await menu;
		await host.settle();
	};
	try {
		expect(counts()).toEqual([1, 1]);
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(counts()).toEqual([1, 1]);
		host.input("/new");
		host.input("\r");
		await host.settle();
		expect(counts()).toEqual([1, 1]);

		// Saving clears the pathless project warning, but not the unrelated warning with a similar path.
		await saveSetting();
		expect(counts()).toEqual([0, 1]);

		rmSync(broken);
		writeFileSync(settings, '{"modelTiers":42}');
		host.input("/reload");
		host.input("\r");
		await host.settle();
		expect(counts()).toEqual([1, 0]);
		await saveSetting();
		expect(counts()).toEqual([0, 0]);
	} finally {
		await host.dispose();
		process.chdir(prevCwd);
		sandbox.restore();
		home.cleanup();
	}
});
