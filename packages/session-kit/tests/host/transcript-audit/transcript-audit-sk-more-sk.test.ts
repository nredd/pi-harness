import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";
import { kit, QUESTION, runHeadless, runRpcK3 as runRpc, seedUsage, tui } from "./transcript-audit-support.ts";

test("sk: other report/say customType caller (/stats) across print, JSON, and RPC with reload", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-sk-more-stats-", onTestFinished);
	seedUsage(root);

	const printOutResult = await runHeadless("text", {
		root,
		factories: [kit(root, ["stats"])],
		commands: [...["/stats"], QUESTION],
		sessionDir: "own",
	});
	expect(printOutResult.code).toBe(0);
	const printOut = { ...printOutResult, outgoing: printOutResult.requests.at(-1) ?? "", lines: [] };
	expect(printOut.stdout).toContain("synthetic-model");
	expect(printOut.stderr).toBe("");
	expect(printOut.persisted).not.toContain("synthetic-model");
	expect(printOut.outgoing).not.toContain("synthetic-model");

	const jsonOutResult = await runHeadless("json", {
		root,
		factories: [kit(root, ["stats"])],
		commands: [...["/stats"], QUESTION],
		sessionDir: "own",
	});
	expect(jsonOutResult.code).toBe(0);
	const jsonOut = { ...jsonOutResult, outgoing: jsonOutResult.requests.at(-1) ?? "", lines: [] };
	expect(jsonOut.stdout).toContain("session-kit:stats");
	expect(jsonOut.persisted).toContain("session-kit:stats");
	expect(jsonOut.outgoing).toContain("synthetic-model");

	const rpcOut = await runRpc({ root, features: ["stats"], commands: ["/stats"] }, [
		(o) => o.stdout.includes("extension_ui_request") && o.stdout.includes("synthetic-model"),
	]);
	const notifies = rpcOut.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify");
	expect(notifies.some((n) => String(n.message).includes("synthetic-model"))).toBe(true);
	expect(rpcOut.stderr).toBe("");
	expect(rpcOut.persisted).not.toContain("synthetic-model");
	expect(rpcOut.outgoing).not.toContain("synthetic-model");
});

test("sk: non-customType report callers (/loop, /goal) across TUI, print, JSON, and RPC", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("transcript-sk-more-report-", onTestFinished);

	// TUI without inspector falls back to notify; absent from session, reload, and next request.
	const env = await tui(root, ["loop", "goal"]);
	try {
		await env.host.submit("/loop");
		expect(env.host.viewport().join("\n")).toContain("no loops");
		await env.host.submit("/goal");
		expect(env.host.viewport().join("\n")).toContain("no goal");
		const { outgoing, persisted } = await env.next();
		expect(persisted).not.toContain("no loops");
		expect(persisted).not.toContain("no goal");
		expect(outgoing).not.toContain("no loops");
		expect(outgoing).not.toContain("no goal");
		await env.host.harness.session.reload();
		expect(JSON.stringify(env.host.harness.session.messages)).not.toContain("no loops");
	} finally {
		await env.host.dispose();
	}

	// TUI with inspector opens the transient inspector overlay; Esc closes without persisting.
	const manager = SessionManager.create(root, join(root, "own-inspector"));
	let mounted!: () => void;
	const ready = new Promise<void>((resolve) => {
		mounted = resolve;
	});
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: manager,
		extensionFactories: [
			kit(root, ["loop", "inspector"]),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		const cmd = host.harness.session.prompt("/loop");
		await ready;
		await host.settle();
		expect(host.viewport().join("\n")).toContain("no loops");
		host.input("\x1b");
		await cmd;
		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("ok");
			},
		]);
		await host.submit(QUESTION);
		const file = manager.getSessionFile();
		expect(file ? readFileSync(file, "utf8") : "").not.toContain("no loops");
		expect(outgoing).not.toContain("no loops");
	} finally {
		await host.dispose();
	}

	// Print text & JSON: notify-only report without customType is silent and absent from session/request.
	for (const mode of ["text", "json"] as const) {
		const outResult = await runHeadless(mode, {
			root,
			factories: [kit(root, ["loop"])],
			commands: [...["/loop"], QUESTION],
			sessionDir: "own",
		});
		expect(outResult.code).toBe(0);
		const out = { ...outResult, outgoing: outResult.requests.at(-1) ?? "", lines: [] };
		expect(out.stdout).not.toContain("no loops");
		expect(out.stderr).toBe("");
		expect(out.persisted).not.toContain("no loops");
		expect(out.outgoing).not.toContain("no loops");
		expect(out.outgoing).toContain(QUESTION);
	}

	// RPC: notify-only report emits extension_ui_request notify frame, absent from session/request.
	const rpc = await runRpc({ root, features: ["loop"], commands: ["/loop"] }, [
		(o) => o.stdout.includes("extension_ui_request") && o.stdout.includes("no loops"),
	]);
	const notifies = rpc.lines.filter((l) => l.type === "extension_ui_request" && l.method === "notify");
	expect(notifies.some((n) => String(n.message).includes("no loops"))).toBe(true);
	expect(rpc.stderr).toBe("");
	expect(rpc.persisted).not.toContain("no loops");
	expect(rpc.outgoing).not.toContain("no loops");
});
