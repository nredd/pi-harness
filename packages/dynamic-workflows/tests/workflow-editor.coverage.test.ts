/**
 * Coverage for the workflow-editor paths the main suite leaves out: the default settings store, failed
 * saves, invalid trigger words, custom-word display and the turn-end restore guard.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, it } from "vitest";
import {
	endsWithTrigger,
	hasTrigger,
	installWorkflowKeywordArming,
	registerWorkflowProgressCommands,
	registerWorkflowTriggerCommand,
	type WorkflowModeState,
} from "../src/workflow-editor.js";
import type { WorkflowSettings, WorkflowSettingsStore } from "../src/workflow-settings.js";
import { fakeAgentDir, withFakeHomeAsync } from "./fixtures/fake-home.js";
import { type CommandRegistryPi, makeCommandRegistryPi, makeNotifyCtx } from "./fixtures/mock-pi.js";

let home: string;
beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "dw-editor-cov-"));
});
afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function failingStore(initial: WorkflowSettings = {}): WorkflowSettingsStore {
	return {
		load: () => initial,
		save: () => {
			throw new Error("disk full");
		},
	};
}

async function run(reg: CommandRegistryPi, name: string, args: string): Promise<string> {
	const command = reg.commands.find((c) => c.name === name);
	assert.ok(command, `${name} registered`);
	const before = reg.sent.length;
	await command.handler(args, makeNotifyCtx().ctx);
	assert.equal(reg.sent.length, before + 1);
	return reg.sent[reg.sent.length - 1]?.content ?? "";
}

function newState(overrides: Partial<WorkflowModeState> = {}): WorkflowModeState {
	return { active: false, keywordTriggerEnabled: true, ...overrides };
}

describe("trigger matching with unusable words", () => {
	it("falls back to the default word when the configured word normalizes to nothing", () => {
		assert.equal(hasTrigger("run a workflow", "/bad"), true);
		assert.equal(hasTrigger("nothing here", ""), false);
		assert.equal(endsWithTrigger("please use workflows", "   "), true);
	});
});

describe("/workflows-trigger", () => {
	it("reports an invalid word for set without touching the state", async () => {
		const reg = makeCommandRegistryPi();
		const state = newState();
		registerWorkflowTriggerCommand(reg.pi, state, { load: () => ({}), save: () => {} });
		assert.match(await run(reg, "workflows-trigger", "set"), /Invalid trigger word/);
		assert.match(await run(reg, "workflows-trigger", "set /nope"), /Invalid trigger word/);
		assert.equal(state.keywordTriggerWord, undefined);
	});

	it("tells the truth when saving set and reset fails", async () => {
		const reg = makeCommandRegistryPi();
		const state = newState();
		registerWorkflowTriggerCommand(reg.pi, state, failingStore());
		assert.match(await run(reg, "workflows-trigger", "set pi-flow"), /"pi-flow" for this session, but .* not be saved/);
		assert.equal(state.keywordTriggerWord, "pi-flow");
		assert.match(
			await run(reg, "workflows-trigger", "reset"),
			/reset to "workflow" for this session, but .* not be saved/,
		);
		assert.equal(state.keywordTriggerWord, "workflow");
	});

	it("reports an off trigger in status and names a custom word on enable", async () => {
		const reg = makeCommandRegistryPi();
		const state = newState({ keywordTriggerEnabled: false, keywordTriggerWord: "pi-flow" });
		registerWorkflowTriggerCommand(reg.pi, state, { load: () => ({}), save: () => {} });
		assert.match(await run(reg, "workflows-trigger", ""), /trigger is off; trigger word is "pi-flow"/);
		assert.match(await run(reg, "workflows-trigger", "on"), /mentioning "pi-flow" in an interactive/);
	});

	it("persists through the default store under the active workflow home", async () => {
		await withFakeHomeAsync(home, async () => {
			const reg = makeCommandRegistryPi();
			registerWorkflowTriggerCommand(reg.pi, newState());
			assert.match(await run(reg, "workflows-trigger", "set pi-flow"), /Saved for new sessions/);
			const file = join(fakeAgentDir(home), "workflows", "settings.json");
			assert.equal(JSON.parse(readFileSync(file, "utf8")).keywordTriggerWord, "pi-flow");
		});
	});
});

describe("/workflows-progress", () => {
	it("tells the truth when saving the mode or the cap fails", async () => {
		const reg = makeCommandRegistryPi();
		registerWorkflowProgressCommands(reg.pi, failingStore());
		assert.match(await run(reg, "workflows-progress", "detailed"), /detailed for this session, but .* not be saved/);
		assert.match(await run(reg, "workflows-progress", "max 12"), /Set to 12 for this session, but .* not be saved/);
	});

	it("falls back to defaults when the store cannot load", async () => {
		const reg = makeCommandRegistryPi();
		registerWorkflowProgressCommands(reg.pi, {
			load: () => {
				throw new Error("corrupt");
			},
			save: () => {},
		});
		assert.match(await run(reg, "workflows-progress", "status"), /is compact, showing up to 8 agents/);
		assert.match(await run(reg, "workflows-progress", "max"), /up to 8 agents per phase/);
	});

	it("reads the default store under the active workflow home", async () => {
		await withFakeHomeAsync(home, async () => {
			const reg = makeCommandRegistryPi();
			registerWorkflowProgressCommands(reg.pi);
			assert.match(await run(reg, "workflows-progress", "status"), /is compact, showing up to 8 agents/);
		});
	});
});

describe("installWorkflowKeywordArming defaults", () => {
	function hookedPi() {
		const handlers = new Map<string, Array<(...args: never[]) => unknown>>();
		const setActive: string[][] = [];
		const reg = makeCommandRegistryPi();
		const pi = {
			...reg.pi,
			on: (event: string, handler: (...args: never[]) => unknown) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			},
			getActiveTools: () => ["read"],
			setActiveTools: (tools: string[]) => setActive.push(tools),
		} as unknown as ExtensionAPI;
		return { pi, handlers, setActive };
	}

	it("starts armed-capable from the default store when no options are given", async () => {
		await withFakeHomeAsync(home, async () => {
			const { pi } = hookedPi();
			const state = installWorkflowKeywordArming(pi);
			assert.equal(state.keywordTriggerEnabled, true);
			assert.equal(state.keywordTriggerWord, "workflow");
		});
	});

	it("falls back to the default trigger when the injected store cannot load", () => {
		const { pi } = hookedPi();
		const state = installWorkflowKeywordArming(pi, undefined, {
			settingsStore: {
				load: () => {
					throw new Error("corrupt");
				},
				save: () => {},
			},
		});
		assert.deepEqual([state.keywordTriggerEnabled, state.keywordTriggerWord], [true, "workflow"]);
	});

	it("leaves the tool set alone on turn_end when nothing was armed", () => {
		const { pi, handlers, setActive } = hookedPi();
		installWorkflowKeywordArming(pi, undefined, { settingsStore: { load: () => ({}), save: () => {} } });
		for (const handler of handlers.get("turn_end") ?? []) handler();
		assert.deepEqual(setActive, []);
	});

	it("ignores session lifecycle events when nothing was armed", () => {
		const { pi, handlers, setActive } = hookedPi();
		installWorkflowKeywordArming(pi, undefined, { settingsStore: { load: () => ({}), save: () => {} } });
		for (const event of ["session_start", "session_shutdown"]) {
			for (const handler of handlers.get(event) ?? []) handler();
		}
		assert.deepEqual(setActive, []);
	});

	it("arms on a host that reports no active tools and restores an empty set", () => {
		const { pi, handlers, setActive } = hookedPi();
		(pi as unknown as { getActiveTools: unknown }).getActiveTools = () => undefined;
		installWorkflowKeywordArming(pi, undefined, { settingsStore: { load: () => ({}), save: () => {} } });
		const [onInput] = handlers.get("input") ?? [];
		assert.ok(onInput);
		const result = (onInput as (e: unknown, c: unknown) => unknown)(
			{ source: "interactive", text: "run a workflow now" },
			{ hasUI: true },
		);
		assert.deepEqual(result, { action: "continue" });
		assert.deepEqual(setActive, [["workflow"]]);
		for (const handler of handlers.get("turn_end") ?? []) handler();
		assert.deepEqual(setActive, [["workflow"], []]);
	});
});
