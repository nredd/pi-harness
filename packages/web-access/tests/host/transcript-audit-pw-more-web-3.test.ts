import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { sandboxAgentDir } from "@nredd/pi-test-lib/sandbox";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";

async function startLocalSearchServer(onTestFinished: (fn: () => void | Promise<void>) => void) {
	let baseUrl = "";
	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
		if (url.pathname === "/search") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(
				JSON.stringify({
					results: [
						{
							title: "Curator Synthetic Result",
							url: `${baseUrl}/curator-page`,
							content: "Synthetic curator snippet CURATOR_SNIPPET_77.",
						},
					],
				}),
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

test("/websearch opens curator with transient notice and POST /submit emits visible web-search-results turning the model", async ({
	onTestFinished,
}) => {
	const baseUrl = await startLocalSearchServer(onTestFinished);
	const sandbox = setupSandboxConfig(
		{
			searchProvider: "searxng",
			searxngBaseUrl: baseUrl,
			ssrf: { allowRanges: ["127.0.0.0/8"] },
			autoOpenBrowser: false,
			webSearch: { allowedProviders: ["searxng"] },
			shortcuts: { activity: "alt+w" },
		},
		onTestFinished,
	);
	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-websearch-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		columns: 200,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		let followUpReq = "";
		host.harness.setResponses([
			(context) => {
				followUpReq = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-curator-followup-reply");
			},
		]);

		await host.submit("/websearch synthetic curator query");

		// Extract the local curator URL (including session token) from the transient notification in viewport
		let curatorUrl = "";
		await vi.waitFor(
			() => {
				const text = host.viewport().join("\n");
				const match = /http:\/\/(?:127\.0\.0\.1|localhost):\d+\/\?session=[a-f0-9-]+/iu.exec(text);
				if (!match) throw new Error(`Waiting for curator URL in viewport:\n${text}`);
				curatorUrl = match[0];
			},
			{ timeout: 1500, interval: 20 },
		);

		const parsed = new URL(curatorUrl);
		const token = parsed.searchParams.get("session");
		expect(token).toBeTruthy();

		// Wait briefly for the background query to populate index 0 on the curator server, then POST /submit
		await vi.waitFor(
			async () => {
				const res = await fetch(`${parsed.origin}/submit`, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ token, selected: [0] }),
				});
				if (!res.ok) throw new Error(`Submit returned ${res.status}: ${await res.text()}`);
			},
			{ timeout: 1500, interval: 50 },
		);

		await vi.waitFor(
			() => {
				if (!followUpReq) throw new Error("Waiting for followUpReq");
			},
			{ timeout: 3000, interval: 20 },
		);
		await host.harness.session.waitForIdle();
		expect(followUpReq).toContain("synthetic curator query");

		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		const persisted = readFileSync(path, "utf8");
		expect(persisted).toContain("web-search-results");
		expect(persisted).not.toContain("Opening web search curator...");
		expect(persisted).not.toContain("Search curator is running. Open manually:");

		const customMsg = manager
			.getBranch()
			.find((e) => e.type === "custom_message" && e.customType === "web-search-results");
		expect(customMsg).toMatchObject({ display: true });

		await host.harness.session.reload();
		expect(JSON.stringify(manager.getBranch())).toContain("web-search-results");
	} finally {
		await host.dispose();
	}
});

test("activity widget shortcut and session_tree/session_shutdown lifecycle hooks stay transient and clean", async ({
	onTestFinished,
}) => {
	const baseUrl = await startLocalSearchServer(onTestFinished);
	const sandbox = setupSandboxConfig(
		{
			searchProvider: "searxng",
			searxngBaseUrl: baseUrl,
			ssrf: { allowRanges: ["127.0.0.0/8"] },
			autoOpenBrowser: false,
			webSearch: { allowedProviders: ["searxng"] },
			shortcuts: { activity: "alt+w" },
		},
		onTestFinished,
	);
	vi.resetModules();
	const webAccessEntry = new URL("../../src/index.ts", import.meta.url).href;
	const { default: webAccess } = (await import(webAccessEntry)) as { default: ExtensionFactory };
	const root = makeTestTempDir("transcript-audit-pw-web-activity-", onTestFinished);
	const manager = SessionManager.create(root, join(root, "sessions"));
	const host = await createInteractiveHarness({
		cwd: root,
		agentSandbox: sandbox,
		sessionManager: manager,
		allowedToolNames: ["web_search", "get_search_content"],
		extensionFactories: [webAccess],
	});
	try {
		// Toggle activity widget on and off via configured shortcut (alt+w = \x1bw)
		host.input("\u001bw");
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).toContain("Web Search Activity");
			},
			{ timeout: 2000, interval: 10 },
		);
		host.input("\u001bw");
		await vi.waitFor(
			() => {
				expect(host.viewport().join("\n")).not.toContain("Web Search Activity");
			},
			{ timeout: 2000, interval: 10 },
		);

		let outgoing = "";
		host.harness.setResponses([
			(context) => {
				outgoing = JSON.stringify(context);
				return fauxAssistantMessage("synthetic-activity-reply");
			},
		]);
		await host.submit("synthetic turn after activity toggle");
		await host.harness.session.waitForIdle();
		const leafId = manager.getLeafId();
		expect(leafId).toBeTruthy();

		// Exercise session_tree lifecycle hook
		if (leafId) {
			const nav = await host.harness.session.navigateTree(leafId);
			expect(nav.cancelled).toBe(false);
		}

		expect(outgoing).not.toContain("Web Search Activity");
		const path = manager.getSessionFile();
		if (!path) throw new Error("session file missing");
		expect(readFileSync(path, "utf8")).not.toContain("Web Search Activity");
	} finally {
		await host.dispose();
	}
});
