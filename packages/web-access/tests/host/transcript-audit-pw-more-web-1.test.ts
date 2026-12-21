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
import { expect, test } from "vitest";

async function startLocalSearchAndPageServer(onTestFinished: (fn: () => void | Promise<void>) => void) {
	let baseUrl = "";
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
		if (url.pathname === "/search") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					results: [
						{
							title: "Synthetic Alpha Page",
							url: `${baseUrl}/page1`,
							content: "Synthetic snippet confirming alpha fact 42.",
						},
						{
							title: "Synthetic Beta Page",
							url: `${baseUrl}/page2`,
							content: "Synthetic snippet confirming beta fact 99.",
						},
					],
				}),
			);
			return;
		}
		if (url.pathname === "/page1" || url.pathname === "/page2") {
			const label = url.pathname === "/page1" ? "Alpha" : "Beta";
			res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
			res.end(
				`<!doctype html><html><head><title>Synthetic ${label} Page</title></head><body><article><h1>Synthetic ${label} Page</h1><p>This synthetic ${label} article verifies offline real-host web extraction with concrete marker SYNTHETIC_${label.toUpperCase()}_BODY.</p></article></body></html>`,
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

function setupLocalWebAccessConfig(baseUrl: string, onTestFinished: (fn: () => void | Promise<void>) => void) {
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
			workflow: "none",
		}),
		"utf8",
	);
	return sandbox;
}

test("web_search, source_check, and fetch_content render tool output, persist web-search-results, and return content to model", async ({
	onTestFinished,
}) => {
	const baseUrl = await startLocalSearchAndPageServer(onTestFinished);
	const sandbox = setupLocalWebAccessConfig(baseUrl, onTestFinished);
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-web-tools-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "source_check", "fetch_content", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		let afterSearchReq = "";
		let afterSourceCheckReq = "";
		let afterFetchReq = "";
		host.harness.setResponses([
			toolCall("web_search", { query: "synthetic alpha fact", provider: "searxng" }),
			(context) => {
				afterSearchReq = JSON.stringify(context);
				return toolCall("source_check", {
					claim: "alpha fact is 42",
					provider: "searxng",
					fetchContent: false,
				});
			},
			(context) => {
				afterSourceCheckReq = JSON.stringify(context);
				return toolCall("fetch_content", { url: `${baseUrl}/page1` });
			},
			(context) => {
				afterFetchReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-web-tools-done");
			},
		]);

		await host.submit("run offline search, source_check, and fetch_content");
		await host.harness.session.waitForIdle();

		// Model requests receive the tool results for all three tools
		expect(afterSearchReq).toContain("Synthetic Alpha Page");
		expect(afterSourceCheckReq).toContain("Synthetic Alpha Page");
		expect(afterFetchReq).toContain("Synthetic Alpha Page");
		expect(afterFetchReq).toContain("responseId");

		// Live viewport renders tool calls/results
		const viewport = host.viewport().join("\n");
		expect(viewport).toContain("synthetic-web-tools-done");

		// Session JSONL persists tool results and web-search-results custom entries
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("web-search-results");
		expect(persisted).toContain("Synthetic Alpha Page");
		expect(persisted).toContain("source_check");
		expect(persisted).toContain("fetch_content");

		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("web-search-results");
	} finally {
		await host.dispose();
	}
});
