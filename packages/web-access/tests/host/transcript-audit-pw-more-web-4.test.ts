import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

test("upgrade-notice paints transient update notification on session_start without persisting or reaching model", async ({
	onTestFinished,
}) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	const noticeDir = join(sandbox.dir, "pi-web-access");
	mkdirSync(noticeDir, { recursive: true });
	writeFileSync(join(noticeDir, "last-seen-version.json"), JSON.stringify({ version: "0.0.1" }), "utf8");
	writeFileSync(join(sandbox.dir, "web-search.json"), JSON.stringify({ workflow: "none" }), "utf8");

	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-upgrade-notice-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).toContain("pi-web-access updated from 0.0.1 to");
			},
			{ timeout: 3000, interval: 20 },
		);

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-upgrade-notice");
			},
		]);
		await host.submit("synthetic prompt after upgrade notice");
		await host.harness.session.waitForIdle();

		expect(outgoing).not.toContain("pi-web-access updated from 0.0.1");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).not.toContain("pi-web-access updated from 0.0.1");
	} finally {
		await host.dispose();
	}
});

test("malformed web-search.json logs console.error diagnostic to stderr without persisting or reaching model", async ({
	onTestFinished,
}) => {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	writeFileSync(join(sandbox.dir, "web-search.json"), "{ invalid json", "utf8");

	const errorLogs: string[] = [];
	const spy = vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
		errorLogs.push(args.map(String).join(" "));
	});
	onTestFinished(() => spy.mockRestore());

	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-console-error-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		expect(errorLogs.some((line) => line.includes("[pi-web-access]"))).toBe(true);

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-after-config-error");
			},
		]);
		await host.submit("synthetic prompt after config error");
		await host.harness.session.waitForIdle();

		expect(outgoing).not.toContain("[pi-web-access]");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).not.toContain("[pi-web-access]");
	} finally {
		await host.dispose();
	}
});

test("extract.ts console.error suppression restores original console.error and curator-page script stays browser-side", async ({
	onTestFinished,
}) => {
	let baseUrl = "";
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
		if (url.pathname === "/sparse") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			// Short HTML without article tags exercises Readability fallback -> Defuddle console suppression path
			res.end("<!doctype html><html><head><title>Sparse</title></head><body><div>Short body</div></body></html>");
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));

	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	const prevAllowHttp = process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
	process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS = "1";
	onTestFinished(() => {
		if (prevAllowHttp === undefined) delete process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
		else process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS = prevAllowHttp;
	});
	writeFileSync(
		join(sandbox.dir, "web-search.json"),
		JSON.stringify({
			searchProvider: "searxng",
			searxngBaseUrl: baseUrl,
			ssrf: { allowRanges: ["127.0.0.0/8"] },
			autoOpenBrowser: false,
			webSearch: { allowedProviders: ["searxng"] },
		}),
		"utf8",
	);

	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-extract-curator-page-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		columns: 200,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["fetch_content", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		const beforeConsoleError = console.error;
		host.harness.setResponses([
			toolCall("fetch_content", { url: `${baseUrl}/sparse` }),
			fauxAssistantMessage("synthetic-sparse-fetch-done"),
		]);
		await host.submit("fetch sparse html page");
		await host.harness.session.waitForIdle();
		// console.error reference is restored identically after extractWithDefuddle
		expect(console.error).toBe(beforeConsoleError);

		// Verify curator-page HTML is served to the browser client (browser-side console.error, not Pi host stderr)
		await host.submit("/websearch browser page check");
		let curatorUrl = "";
		await vi.waitFor(
			() => {
				const match = /http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?session=[a-f0-9-]+/iu.exec(
					host.viewport().join("\n"),
				);
				if (!match) throw new Error("Waiting for curator URL");
				curatorUrl = match[0];
			},
			{ timeout: 3000, interval: 20 },
		);
		const pageRes = await fetch(curatorUrl);
		expect(pageRes.ok).toBe(true);
		const html = await pageRes.text();
		expect(html).toContain("<script>");
		expect(html).toContain("console.error");
	} finally {
		await host.dispose();
	}
});

test("mcp-cli standalone subprocess keeps stdout clean for JSON-RPC and exits cleanly on stdin EOF", () => {
	const mcpCliPath = resolve(import.meta.dirname, "../../src/mcp-cli.ts");
	const result = spawnSync(process.execPath, [mcpCliPath], {
		input: "",
		encoding: "utf8",
		timeout: 10000,
	});
	expect(result.error).toBeUndefined();
	expect(result.status).toBe(0);
	expect(result.stdout).toBe("");
});
