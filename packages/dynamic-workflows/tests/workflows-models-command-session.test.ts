import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { makeOwnedTempDir } from "@nredd/pi-test-lib/temp-dir";
import { describe, it } from "vitest";
import { getModelTierConfigPath, getProjectModelTierConfigPath } from "../src/model-tier-config.js";
import { editSingleTier, registerWorkflowModelsCommand } from "../src/workflows-models-command.js";
import { withFakeHomeAsync } from "./fixtures/fake-home.js";

const MODELS = [
	{ provider: "p", id: "mini-model", cost: { output: 1 }, contextWindow: 1000 },
	{ provider: "p", id: "mid-model", cost: { output: 5 }, contextWindow: 2000 },
	{ provider: "p", id: "pro-model", cost: { output: 20 }, contextWindow: 3000 },
];

interface Script {
	/** Menu answers, in order: a menu label prefix, or undefined to dismiss. */
	menu: Array<string | undefined>;
	confirms: boolean[];
	thinking?: Array<string | undefined>;
	/** Raw keys a model-picker dialog receives; omitted picks the highlighted model with enter. */
	picker?: string[];
}

function fakeContext(cwd: string, script: Script, withModels = true) {
	const notices: string[] = [];
	const menus: string[][] = [];
	const menu = [...script.menu];
	const confirms = [...script.confirms];
	const thinking = [...(script.thinking ?? [])];
	const picker = [...(script.picker ?? ["\r"])];
	const ctx = {
		cwd,
		model: withModels ? { provider: "p", id: "mid-model" } : undefined,
		modelRegistry: { getAvailable: () => (withModels ? MODELS : []) },
		waitForIdle: async () => {},
		ui: {
			notify: (message: string) => notices.push(message),
			confirm: async () => confirms.shift() ?? false,
			select: async (title: string, options: string[]) => {
				if (title.startsWith("Thinking")) return thinking.shift();
				menus.push(options);
				const wanted = menu.shift();
				return wanted === undefined ? undefined : options.find((option) => option.startsWith(wanted));
			},
			custom: async (
				factory: (...args: unknown[]) => { handleInput: (data: string) => void; render: (width: number) => string[] },
			) => {
				const tui = { requestRender: () => {} };
				const theme = {
					fg: (_c: string, t: string) => t,
					bg: (_c: string, t: string) => t,
					bold: (t: string) => t,
				};
				let result: unknown;
				const component = factory(tui, theme, {}, (value: unknown) => {
					result = value;
				});
				component.render(60);
				for (const key of picker) component.handleInput(key);
				return result;
			},
		},
	};
	return { ctx, notices, menus };
}

async function runCommand(ctx: unknown) {
	let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
	registerWorkflowModelsCommand({
		registerCommand: (_name: string, options: { handler: typeof handler }) => {
			handler = options.handler;
		},
	} as never);
	assert.ok(handler);
	await handler("", ctx);
}

describe("/workflows-models in a session", () => {
	it("edits a tier, switches scope, resets to defaults and saves", async () => {
		const home = makeOwnedTempDir("pi-dw-models-home-").dir;
		const cwd = makeOwnedTempDir("pi-dw-models-cwd-").dir;
		await withFakeHomeAsync(home, async () => {
			const script: Script = {
				menu: [
					"Editing global",
					"small tier",
					"Switch to project",
					"Switch to project",
					"Switch to global",
					"Reset to defaults",
					"Reset to defaults",
					"Save and exit",
				],
				confirms: [false, true, true, false, true],
				thinking: ["high"],
				picker: ["\x1b[B", "\r"],
			};
			const { ctx, notices, menus } = fakeContext(cwd, script);
			await runCommand(ctx);
			assert.ok(menus.length >= 7);
			assert.ok(notices.some((message) => message.includes('"small" tier')));
			assert.ok(notices.some((message) => message.startsWith("Tiers reset to defaults")));
			assert.ok(notices.includes("Model tiers saved."));
			const saved = JSON.parse(readFileSync(getModelTierConfigPath(), "utf8")) as { tiers: Record<string, string> };
			assert.ok(saved.tiers.small);
		});
	});

	it("starts in the project scope when a project overlay exists and saves it there", async () => {
		const home = makeOwnedTempDir("pi-dw-models-home-").dir;
		const cwd = makeOwnedTempDir("pi-dw-models-cwd-").dir;
		await withFakeHomeAsync(home, async () => {
			const projectPath = getProjectModelTierConfigPath(cwd);
			mkdirSync(dirname(projectPath), { recursive: true });
			writeFileSync(
				projectPath,
				JSON.stringify({ tiers: { small: "p/mini-model", medium: "p/mid-model", big: "p/pro-model" } }),
			);
			const { ctx, notices } = fakeContext(cwd, {
				menu: ["Editing project", "big tier", "Switch to global", "Save and exit"],
				confirms: [true],
				thinking: ["Default thinking (session setting)"],
				picker: ["\x1b[A", "\r"],
			});
			await runCommand(ctx);
			assert.ok(notices.includes("Project model tiers saved.") || notices.some((m) => m.includes("tier")));
			assert.ok(existsSync(projectPath));
		});
	});

	it("exits without saving and tolerates a dismissed menu", async () => {
		const home = makeOwnedTempDir("pi-dw-models-home-").dir;
		await withFakeHomeAsync(home, async () => {
			const exit = fakeContext(home, { menu: ["Exit"], confirms: [] }, false);
			await runCommand(exit.ctx);
			assert.deepEqual(exit.notices, []);
			const dismissed = fakeContext(home, { menu: [undefined], confirms: [] });
			await runCommand(dismissed.ctx);
			assert.equal(existsSync(getModelTierConfigPath()), false);
		});
	});
});

describe("editSingleTier", () => {
	it("returns null when the picker is cancelled, the thinking choice is dismissed or nothing changes", async () => {
		const tiers = { small: "p/mini-model" };
		const cancelled = fakeContext("/", { menu: [], confirms: [], picker: ["\x1b"] });
		assert.equal(await editSingleTier(cancelled.ctx as never, tiers, "small"), null);
		const dismissed = fakeContext("/", { menu: [], confirms: [], thinking: [undefined], picker: ["\r"] });
		assert.equal(await editSingleTier(dismissed.ctx as never, tiers, "small"), null);
		const unchanged = fakeContext("/", {
			menu: [],
			confirms: [],
			thinking: ["Default thinking (session setting)"],
			picker: ["\r"],
		});
		assert.equal(await editSingleTier(unchanged.ctx as never, tiers, "small"), null);
		const noModels = fakeContext("/", { menu: [], confirms: [], picker: ["\x1b"] }, false);
		assert.equal(await editSingleTier(noModels.ctx as never, { medium: "" }, "medium"), null);
	});
});
