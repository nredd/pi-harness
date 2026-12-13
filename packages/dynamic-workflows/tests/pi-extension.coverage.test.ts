/**
 * Coverage for the extension factory's session and handoff edges: the header probe, manager option
 * callbacks, version-mismatch pausing, cross-project rebuilds and the settings callbacks handed to the
 * task panel and keyword arming.
 */

import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { discardWorkflowRuntime, handoffWorkflowRuntime, WORKFLOW_EXTENSION_VERSION } from "../src/extension-reload.js";
import { _resetDeliveryRegistriesForTests } from "../src/task-panel.js";
import { withFakeHome } from "./fixtures/fake-home.js";

// biome-ignore lint/suspicious/noExplicitAny: captured option bags are inspected structurally.
type Anything = any;

const captured = vi.hoisted(() => ({
	managers: [] as Array<{ options: Anything; instance: Anything }>,
	panels: [] as Anything[],
	deliveries: [] as Anything[],
	arming: [] as Anything[],
}));

vi.mock("../src/workflow-manager.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/workflow-manager.js")>();
	class CapturingManager extends actual.WorkflowManager {
		constructor(options: Anything) {
			super(options);
			captured.managers.push({ options, instance: this });
		}
	}
	return { ...actual, WorkflowManager: CapturingManager };
});

vi.mock("../src/task-panel.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/task-panel.js")>();
	return {
		...actual,
		installResultDelivery: (...args: Parameters<typeof actual.installResultDelivery>) => {
			captured.deliveries.push(args[2]);
			return actual.installResultDelivery(...args);
		},
		installTaskPanel: (...args: Parameters<typeof actual.installTaskPanel>) => {
			captured.panels.push(args[3]);
			return actual.installTaskPanel(...args);
		},
	};
});

vi.mock("../src/workflow-editor.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/workflow-editor.js")>();
	return {
		...actual,
		installWorkflowKeywordArming: (...args: Parameters<typeof actual.installWorkflowKeywordArming>) => {
			captured.arming.push(args[2]);
			return actual.installWorkflowKeywordArming(...args);
		},
	};
});

import extension, { sessionFileCwd } from "../src/pi-extension.js";

afterEach(() => {
	discardWorkflowRuntime();
	_resetDeliveryRegistriesForTests();
	captured.managers.length = 0;
	captured.panels.length = 0;
	captured.deliveries.length = 0;
	captured.arming.length = 0;
});

function host() {
	const handlers: Record<string, Array<(...args: Anything[]) => Anything>> = {};
	const pi = {
		registerTool: () => {},
		registerCommand: () => {},
		getCommands: () => [],
		on: (event: string, handler: (...args: Anything[]) => Anything) => {
			handlers[event] = [...(handlers[event] ?? []), handler];
		},
		getActiveTools: () => ["bash", "tool_search"],
		setActiveTools: () => {},
		sendMessage: () => {},
	} as unknown as ExtensionAPI;
	const notices: Array<{ message: string; level?: string }> = [];
	const ctx = (extra: Record<string, unknown> = {}) => ({
		cwd: undefined as string | undefined,
		model: undefined,
		modelRegistry: {},
		sessionManager: undefined,
		ui: { setWidget: () => {}, notify: (message: string, level?: string) => notices.push({ message, level }) },
		...extra,
	});
	return { pi, handlers, notices, ctx };
}

describe("sessionFileCwd", () => {
	it("reads a header longer than one probe chunk and rejects broken or unreadable files", () => {
		const dir = makeTestTempDir("dw-pi-ext-probe-", onTestFinished);
		const long = join(dir, "long.jsonl");
		const deep = join(dir, "x".repeat(5000));
		writeFileSync(long, `${JSON.stringify({ type: "session", cwd: deep })}\n`);
		assert.equal(sessionFileCwd(long), resolve(deep));

		const broken = join(dir, "broken.jsonl");
		writeFileSync(broken, "{not json\n");
		assert.equal(sessionFileCwd(broken), undefined);

		const locked = join(dir, "locked.jsonl");
		writeFileSync(locked, `${JSON.stringify({ type: "session", cwd: dir })}\n`);
		chmodSync(locked, 0o000);
		onTestFinished(() => chmodSync(locked, 0o600));
		assert.equal(sessionFileCwd(locked), undefined);
	});
});

describe("extension factory", () => {
	it("hands saved workflows and the web-research toolset to the manager", () => {
		const home = makeTestTempDir("dw-pi-ext-home-", onTestFinished);
		withFakeHome(home, () => {
			extension(host().pi);
			const { options } = captured.managers[0];
			assert.equal(options.loadSavedWorkflow("no-such-saved-workflow"), undefined);
			const tools = options.toolsets["web-research"]();
			assert.ok(tools.some((tool: { name: string }) => tool.name === "web_fetch" || tool.name === "web_search"));
		});
	});

	it("pauses a runtime from another extension version and tells the user once the session starts", () => {
		const home = makeTestTempDir("dw-pi-ext-home-", onTestFinished);
		withFakeHome(home, () => {
			const pause = vi.fn(() => true);
			handoffWorkflowRuntime({
				cwd: process.cwd(),
				extensionVersion: `${WORKFLOW_EXTENSION_VERSION}-old`,
				manager: {
					listLiveRuns: () => [{ runId: "r1", status: "running" }],
					pause,
				} as unknown as Anything,
				effort: { level: "off" },
			});
			const h = host();
			extension(h.pi);
			assert.deepEqual(pause.mock.calls, [["r1"]]);
			h.handlers.session_start[0]({}, h.ctx({ cwd: process.cwd() }));
			assert.equal(h.notices.length, 1);
			assert.match(h.notices[0].message, /Paused 1 active workflow/);
			assert.equal(h.notices[0].level, "warning");
			h.handlers.session_start[0]({}, h.ctx({ cwd: process.cwd() }));
			assert.equal(h.notices.length, 1);
		});
	});

	it("rebuilds for another project, pausing live runs and reporting them", () => {
		const home = makeTestTempDir("dw-pi-ext-home-", onTestFinished);
		const project = makeTestTempDir("dw-pi-ext-project-", onTestFinished);
		mkdirSync(project, { recursive: true });
		withFakeHome(home, () => {
			const h = host();
			extension(h.pi);
			const first = captured.managers[0].instance;
			first.listLiveRuns = () => [{ runId: "live", status: "running" }];
			const pause = vi.fn(() => true);
			first.pause = pause;
			h.handlers.session_start[0]({}, h.ctx({ cwd: project }));
			assert.equal(pause.mock.calls.length, 1);
			assert.equal(captured.managers.length, 2);
			assert.equal(resolve(captured.managers[1].instance.getCwd()), resolve(project));
			assert.match(h.notices[0].message, /Paused 1 active workflow/);
			// The rebuilt manager's delivery settings follow the new project.
			assert.ok(captured.panels[0].loadSettings());
			assert.equal(captured.deliveries.length, 2);
			assert.ok(captured.deliveries[1].loadSettings());
		});
	});

	it("falls back to the process directory and global history without a session cwd or manager", () => {
		const home = makeTestTempDir("dw-pi-ext-home-", onTestFinished);
		withFakeHome(home, () => {
			const h = host();
			extension(h.pi);
			h.handlers.session_start[0]({}, h.ctx());
			assert.equal(captured.managers.length, 1);
			h.handlers.model_select[0]({ model: undefined });
			h.handlers.model_select[0]({ model: { provider: "p", id: "m" } });
		});
	});

	it("loads and saves settings for the task panel and keyword arming", () => {
		const home = makeTestTempDir("dw-pi-ext-home-", onTestFinished);
		withFakeHome(home, () => {
			const h = host();
			extension(h.pi);
			h.handlers.session_start[0](
				{},
				h.ctx({ cwd: process.cwd(), sessionManager: { getSessionId: () => "s1", getSessionFile: () => undefined } }),
			);
			expect(captured.panels[0].loadSettings()).toBeDefined();
			const store = captured.arming[0].settingsStore;
			store.save({ keywordTriggerEnabled: false });
			assert.equal(store.load().keywordTriggerEnabled, false);
		});
	});
});
