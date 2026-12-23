import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { Type } from "@sinclair/typebox";
import { expect, test, vi } from "vitest";

// Load via runtime URL so test-lib's stricter tsconfig does not typecheck deferred-context-engine/src
const deferredEntry = new URL("../../src/index.ts", import.meta.url).href;
const { default: registerDeferred } = (await import(deferredEntry)) as { default: ExtensionFactory };

test("deferred-context-engine session_start cautions and all /deferred subcommands stay out of session JSONL and provider requests", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("audit-r1-def-cmds-", onTestFinished);
	const configPath = join(root, "deferred-tools.json");
	writeFileSync(
		configPath,
		JSON.stringify({
			enabled: true,
			blockedTools: ["synth_blocked"],
		}),
	);
	vi.stubEnv("PI_DEFERRED_TOOLS_CONFIG", configPath);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		initialActiveToolNames: ["synth_blocked", "synth_extra"],
		extensionFactories: [
			(pi) => {
				pi.registerTool({
					name: "synth_blocked",
					label: "SynthBlocked",
					description: "Synthetic blocked tool",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "blocked-ran" }], details: {} };
					},
				});
				pi.registerTool({
					name: "synth_extra",
					label: "SynthExtra",
					description: "Synthetic extra tool",
					parameters: Type.Object({}),
					async execute() {
						return { content: [{ type: "text", text: "extra-ran" }], details: {} };
					},
				});
			},
			registerDeferred,
		],
	});
	const outgoing: string[] = [];
	host.harness.setResponses([
		(context) => {
			outgoing.push(JSON.stringify(context));
			return fauxAssistantMessage("synthetic-deferred-cmd-answer");
		},
	]);
	try {
		await host.settle();
		// session_start caution warnings for blockedTools / withheld pins
		expect(host.viewport().join("\n")).toMatch(/CAUTION|blocked|withheld/i);

		// /deferred status & /deferred config & /deferred audit
		await host.submit("/deferred status");
		expect(host.viewport().join("\n")).toContain("deferred on");
		await host.submit("/deferred config");
		expect(host.viewport().join("\n")).toContain("config:");
		await host.submit("/deferred audit");
		expect(host.viewport().join("\n")).toContain("schemas=");

		// /deferred blocked (populated)
		await host.submit("/deferred blocked");
		expect(host.viewport().join("\n")).toContain("synth_blocked");
		host.input("\x1b");
		await host.settle();

		// /deferred apply
		await host.submit("/deferred apply");
		expect(host.viewport().join("\n")).toContain("applied");

		// /deferred unblock usage, session unblock, and --persist unblock
		await host.submit("/deferred unblock");
		expect(host.viewport().join("\n")).toContain("usage");
		await host.submit("/deferred unblock synth_blocked");
		expect(host.viewport().join("\n")).toContain("session unblock");
		await host.submit("/deferred blocked");
		expect(host.viewport().join("\n")).toContain("session-unblocked");
		host.input("\x1b");
		await host.settle();
		await host.submit("/deferred unblock synth_blocked --persist");
		expect(host.viewport().join("\n")).toContain("persist removed from blockedTools: synth_blocked");
		expect(readFileSync(configPath, "utf8")).not.toContain("synth_blocked");

		// /deferred reload clean + invalid command + exception on malformed JSON
		await host.submit("/deferred reload");
		expect(host.viewport().join("\n")).toContain("reloaded");
		await host.submit("/deferred bogus-subcommand");
		expect(host.viewport().join("\n")).toMatch(/unknown|usage/i);
		writeFileSync(configPath, "{broken-json");
		await host.submit("/deferred reload");
		expect(host.viewport().join("\n")).toContain("deferred error:");

		// Submit a real turn and verify none of the command notifications leaked into session JSONL or outgoing request
		await host.submit("synthetic-after-deferred-cmds");
		const file = manager.getSessionFile();
		if (!file) throw new Error("Missing session file");
		const persisted = readFileSync(file, "utf8");
		for (const marker of ["persist removed from blockedTools", "deferred error:", "schemas=", "session unblock"]) {
			expect(persisted).not.toContain(marker);
			expect(outgoing[0]).not.toContain(marker);
		}
		expect(outgoing[0]).toContain("synthetic-after-deferred-cmds");
	} finally {
		await host.dispose();
		vi.unstubAllEnvs();
	}
}, 30_000);
