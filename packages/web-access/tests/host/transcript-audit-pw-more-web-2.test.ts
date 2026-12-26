import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { toolCall } from "@nredd/pi-test-lib/faux";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

async function startLocalServer(onTestFinished: (fn: () => void | Promise<void>) => void) {
	let baseUrl = "";
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
		if (url.pathname === "/search") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					results: [
						{
							title: "Synthetic BG Page",
							url: `${baseUrl}/bg-page`,
							content: "Synthetic background fetch snippet.",
						},
					],
				}),
			);
			return;
		}
		if (url.pathname === "/bg-page") {
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(
				"<!doctype html><html><head><title>Synthetic BG Page</title></head><body><article><h1>Synthetic BG Page</h1><p>Full background content marker BG_FETCH_MARKER_99.</p></article></body></html>",
			);
			return;
		}
		res.writeHead(404);
		res.end("not found");
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address() as AddressInfo;
	baseUrl = `http://127.0.0.1:${address.port}`;
	onTestFinished(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	);
	return baseUrl;
}

function setupSandboxConfig(config: Record<string, unknown>, onTestFinished: (fn: () => void | Promise<void>) => void) {
	const sandbox = sandboxAgentDir();
	onTestFinished(() => sandbox.restore());
	const prevAllowHttp = process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
	process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS = "1";
	onTestFinished(() => {
		if (prevAllowHttp === undefined) delete process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
		else process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS = prevAllowHttp;
	});
	writeFileSync(join(sandbox.dir, "web-search.json"), JSON.stringify(config), "utf8");
	return sandbox;
}

test("publish persists web-search-results across reload and background content fetch turns the model with an unpainted web-search-content-ready", async ({
	onTestFinished,
}) => {
	const baseUrl = await startLocalServer(onTestFinished);
	const sandbox = setupSandboxConfig(
		{
			searchProvider: "searxng",
			searxngBaseUrl: baseUrl,
			ssrf: { allowRanges: ["127.0.0.0/8"] },
			workflow: "none",
		},
		onTestFinished,
	);
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-web-bg-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		let contentReadyRequest = "";
		host.harness.setResponses([
			toolCall("web_search", { query: "synthetic bg query", provider: "searxng", includeContent: true }),
			fauxAssistantMessage("synthetic-search-ack"),
			(context) => {
				contentReadyRequest = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-bg-ready-ack");
			},
		]);

		await host.submit("search with background content fetch");
		await vi.waitFor(
			() => {
				expect(contentReadyRequest).toContain("Content fetched for 1/1 URLs");
			},
			{ timeout: 5000, interval: 20 },
		);
		await host.harness.session.waitForIdle();

		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("web-search-results");
		expect(persisted).toContain("web-search-content-ready");
		expect(persisted).toContain("Content fetched for 1/1 URLs");

		const readyEntry = manager
			.getBranch()
			.find((e) => e.type === "custom_message" && e.customType === "web-search-content-ready");
		expect(readyEntry).toMatchObject({ display: false });
		await host.settle();
		expect(host.viewport().join("\n")).toContain("synthetic-bg-ready-ack");
		expect(host.viewport().join("\n")).not.toContain("Content fetched for");

		// Reload session and verify stored results survive via publish() + startSession() restore
		await host.harness.session.reload();
		const restoredEntries = manager
			.getBranch()
			.filter((e) => e.type === "custom" && e.customType === "web-search-results");
		expect(restoredEntries.length).toBeGreaterThanOrEqual(2);
	} finally {
		await host.dispose();
	}
});

test("tool-activation dynamic mode exposes web_enable first and activates web tools on the next request without appending custom messages", async ({
	onTestFinished,
}) => {
	const baseUrl = await startLocalServer(onTestFinished);
	const sandbox = setupSandboxConfig(
		{
			searchProvider: "searxng",
			searxngBaseUrl: baseUrl,
			ssrf: { allowRanges: ["127.0.0.0/8"] },
			workflow: "none",
			toolActivation: "dynamic",
		},
		onTestFinished,
	);
	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-web-activation-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_enable", "web_search", "source_check", "fetch_content", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		let firstReq = "";
		let secondReq = "";
		host.harness.setResponses([
			(context) => {
				firstReq = JSON.stringify(context);
				return toolCall("web_enable", {});
			},
			(context) => {
				secondReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-web-enabled");
			},
		]);

		await host.submit("enable web tools dynamically");
		await host.harness.session.waitForIdle();

		expect(firstReq).toContain('"name":"web_enable"');
		expect(firstReq).not.toContain('"name":"web_search"');
		expect(secondReq).toContain('"name":"web_search"');
		expect(secondReq).toContain('"name":"fetch_content"');
		expect(manager.getBranch().some((e) => e.type === "custom_message")).toBe(false);
	} finally {
		await host.dispose();
	}
});
