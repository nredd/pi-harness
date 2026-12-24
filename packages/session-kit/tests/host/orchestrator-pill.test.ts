/** The orchestrator pill as stock `InteractiveMode` and the `preset` footer paint it. */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { getApiProvider, registerApiProvider } from "@earendil-works/pi-ai/compat";
import { DefaultResourceLoader, type ExtensionAPI, SettingsManager } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { deferred } from "@nredd/pi-test-lib/deferred";
import {
	createHarness,
	createTestUiContext,
	type FauxResponseFactory,
	fauxAssistantMessage,
	type Harness,
} from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import xterm from "@xterm/headless";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createExpandedFooter } from "../../../preset/src/index.ts";
import { createSessionKit } from "../../src/index.ts";
import { PLAN_STATE_ENTRY } from "../../src/shared.ts";
import { configFor } from "../fixtures/session.ts";
import { advance, reconcileTurn } from "../fixtures/watchdog.ts";

const KEY = "session-kit-orchestrator";
const ACTIVE = "◆ orchestrator";
const NEEDS_YOU = "◆ orchestrator: needs you";
const STALLED = "◆ orchestrator: stalled";
const PAUSED = "◇ orchestrator: paused";
const COLORS = { [ACTIVE]: "accent", [NEEDS_YOU]: "warning", [STALLED]: "warning", [PAUSED]: "muted" } as const;
type Label = keyof typeof COLORS;

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A scratch agent directory with the `orchestrator` prompt template and skill, and the kit on a fake clock. */
async function loadKit(entry: "prompt" | "skill") {
	const root = makeTestTempDir("orchestrator-pill-", (cleanup) => void cleanups.push(cleanup));
	const agentDir = join(root, "agent");
	mkdirSync(join(agentDir, "prompts"), { recursive: true });
	const skills: string[] = [];
	if (entry === "prompt") writeFileSync(join(agentDir, "prompts", "orchestrator.md"), "Drive the queue: $ARGUMENTS\n");
	else {
		const skill = join(root, "skills", "orchestrator");
		mkdirSync(skill, { recursive: true });
		writeFileSync(
			join(skill, "SKILL.md"),
			"---\nname: orchestrator\ndescription: Drive the fleet\ndisable-model-invocation: true\n---\nFleet loop.\n",
		);
		skills.push(join(skill, "SKILL.md"));
	}
	const clock = new FakeClock();
	const api: { current?: ExtensionAPI } = {};
	const loader = new DefaultResourceLoader({
		cwd: root,
		agentDir,
		settingsManager: SettingsManager.inMemory(),
		noExtensions: true,
		noSkills: true,
		additionalSkillPaths: skills,
		noThemes: true,
		noContextFiles: true,
		extensionFactories: [
			createSessionKit({ config: configFor("watchdog"), agentDir, clock }),
			createExpandedFooter(),
			(pi) => {
				api.current = pi;
			},
		],
	});
	await loader.reload();
	return {
		root,
		clock,
		loader,
		pi: (): ExtensionAPI => {
			if (!api.current) throw new Error("extensions did not load");
			return api.current;
		},
	};
}

async function startTerminal(options: { entry?: "prompt" | "skill"; theme?: "dark" | "light" } = {}) {
	const kit = await loadKit(options.entry ?? "prompt");
	const host = await createInteractiveHarness({
		cwd: kit.root,
		resourceLoader: kit.loader,
		allowNewSession: true,
		allowedToolNames: ["orchestrator_checkpoint"],
		settings: { theme: options.theme ?? "dark" },
	});
	cleanups.push(() => host.dispose());
	return { ...kit, host };
}

/** Every rendered row that carries a pill glyph, with its escape sequences. */
function pillRows(host: InteractiveHarness): string[] {
	return host.tui.render(host.terminal.columns).filter((line) => /[◆◇] orchestrator/.test(line));
}

/** The pill label each footer row shows, as painted on the terminal. */
function painted(host: InteractiveHarness): string[] {
	return host.viewport().flatMap((line) => line.match(/[◆◇] orchestrator(?:: (?:needs you|stalled|paused))?/g) ?? []);
}

/** The columns of `line` painted inverse and bold, as their text. */
async function filled(line: string, columns: number): Promise<string> {
	const emulator = new xterm.Terminal({ cols: columns, rows: 1, allowProposedApi: true });
	try {
		await new Promise<void>((resolve) => emulator.write(line, resolve));
		const row = emulator.buffer.active.getLine(0);
		return Array.from({ length: columns }, (_, column) => row?.getCell(column))
			.map((cell) => (cell?.isInverse() && cell.isBold() ? cell.getChars() : ""))
			.join("");
	} finally {
		emulator.dispose();
	}
}

/** The footer shows exactly this pill, filled, padded and in its theme color, without spilling. */
async function expectPill(host: InteractiveHarness, label: Label): Promise<void> {
	const { theme } = host.harness.session.extensionRunner.getUIContext();
	const styled = theme.inverse(theme.bold(theme.fg(COLORS[label], ` ${label} `)));
	for (const width of [40, 80, 200]) {
		host.resize(width, 40);
		await host.settle();
		expect(painted(host)).toEqual([label]);
		expect(host.wrappedRows()).toEqual([]);
		expect(host.tui.render(width).filter((line) => visibleWidth(line) > width)).toEqual([]);
		const rows = pillRows(host);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toContain(styled);
		expect(await filled(rows[0] ?? "", width)).toBe(` ${label} `);
	}
}

/** Let the wake fire and the turn it starts finish, then repaint. */
async function wake(host: InteractiveHarness, clock: FakeClock, ms?: number): Promise<void> {
	await advance(host.harness, clock, ms);
	await host.settle();
}

/** Start a turn no human typed, press Escape during it, and wait for the abort to land. */
async function escapeTurn(host: InteractiveHarness, pi: ExtensionAPI): Promise<void> {
	const started = deferred<void>();
	const release = deferred<void>();
	const held: FauxResponseFactory = async () => {
		started.resolve();
		await release.promise;
		return fauxAssistantMessage("interrupted");
	};
	host.harness.setResponses([held]);
	pi.sendMessage({ customType: "pill-test", content: "continue", display: false }, { triggerTurn: true });
	await started.promise;
	host.input("\x1b");
	release.resolve();
	await host.harness.session.waitForIdle();
	await host.settle();
}

describe("orchestrator pill in the preset footer", () => {
	it.each(["dark", "light"] as const)("follows the assignment at every width in the %s theme", async (theme) => {
		const { host, pi } = await startTerminal({ theme });
		expect(pillRows(host)).toEqual([]);

		host.harness.setResponses([fauxAssistantMessage("driving")]);
		await host.submit("/orchestrator ship");
		await expectPill(host, ACTIVE);

		host.harness.setResponses([...reconcileTurn("owner_wait"), fauxAssistantMessage("need a decision")]);
		await host.submit("report");
		await expectPill(host, NEEDS_YOU);

		// The reply is material; the nudge it earns goes unanswered.
		host.harness.setResponses([fauxAssistantMessage("noted"), fauxAssistantMessage("ignoring the nudge")]);
		await host.submit("decided");
		await expectPill(host, STALLED);

		// Escape keeps the ignored-nudge stall, and paused outranks it.
		await escapeTurn(host, pi());
		await expectPill(host, PAUSED);

		await host.submit("/orchestrator-watchdog resume");
		await expectPill(host, ACTIVE);

		await host.submit("/orchestrator-watchdog stop");
		expect(pillRows(host)).toEqual([]);
		expect(painted(host)).toEqual([]);
	});

	it("appears on /skill:orchestrator, pauses on Escape, and is gone once the assignment completes", async () => {
		const { host, clock, pi } = await startTerminal({ entry: "skill" });
		host.harness.setResponses([fauxAssistantMessage("driving")]);
		await host.submit("/skill:orchestrator ship");
		await expectPill(host, ACTIVE);

		await escapeTurn(host, pi());
		await expectPill(host, PAUSED);
		await host.submit("/orchestrator-watchdog resume");

		// A worker completion wakes the idle root, which reports the work done.
		host.harness.setResponses([...reconcileTurn("complete"), fauxAssistantMessage("all done")]);
		pi().events.emit("subagents:completed", { id: "worker", settleSeq: 1, wakesParent: true });
		await wake(host, clock);
		expect(painted(host)).toEqual([]);
	});

	it("stalls on a wake that goes unanswered", async () => {
		const { host, clock, pi } = await startTerminal();
		host.harness.setResponses([fauxAssistantMessage("driving")]);
		await host.submit("/orchestrator ship");
		host.harness.setResponses([fauxAssistantMessage("ignoring the nudge")]);
		pi().events.emit("subagents:completed", { id: "worker", settleSeq: 1, wakesParent: true });
		await wake(host, clock);
		expect(painted(host)).toEqual([STALLED]);
	});

	it("shows none for typed commands and text that never start an assignment", async () => {
		const { host } = await startTerminal();
		await host.submit("/orchestrator-watchdog");
		host.harness.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
		await host.submit("/orchestratorx");
		await host.submit("please /orchestrator later");
		expect(pillRows(host)).toEqual([]);
	});

	it("clears with reload, /new and tree navigation, and comes back when re-armed", async () => {
		const { host, loader } = await startTerminal();
		const arm = async () => {
			host.harness.setResponses([fauxAssistantMessage("driving")]);
			await host.submit("/orchestrator ship");
			expect(painted(host)).toEqual([ACTIVE]);
		};

		await arm();
		// A real reload resets the API providers, and only the shared harness's own loader restores the faux one.
		const api = host.harness.getModel().api;
		const provider = getApiProvider(api);
		if (!provider) throw new Error(`faux transport missing: ${api}`);
		host.input("/reload");
		host.input("\r");
		await host.settle();
		registerApiProvider(provider);
		expect(painted(host)).toEqual([]);
		await arm();

		// The shared harness hands its loader to the replacement session, so load fresh instances first.
		await loader.reload();
		host.input("/new");
		host.input("\r");
		await host.settle();
		expect(painted(host)).toEqual([]);
		await arm();

		const first = host.harness.sessionManager
			.getEntries()
			.find((entry) => entry.type === "message" && entry.message.role === "user");
		if (!first) throw new Error("no user message to navigate to");
		await host.harness.session.navigateTree(first.id);
		await host.settle();
		expect(painted(host)).toEqual([]);
		// The same extension instance publishes again after clearing it.
		await arm();
	});
});

describe("orchestrator pill publishing", () => {
	async function start(mode: "tui" | "rpc" | "print" | "json", sessionName?: string) {
		const kit = await loadKit("prompt");
		const setStatus = vi.fn<(key: string, text: string | undefined) => void>();
		const harness: Harness = await createHarness({
			cwd: kit.root,
			resourceLoader: kit.loader,
			settings: { retry: { enabled: false }, compaction: { enabled: false } },
		});
		cleanups.push(async () => {
			await harness.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			harness.cleanup();
		});
		if (sessionName) harness.session.sessionManager.appendSessionInfo(sessionName);
		await harness.session.bindExtensions({ mode, uiContext: createTestUiContext({ setStatus }) });
		const published = () => setStatus.mock.calls.filter(([key]) => key === KEY).map(([, text]) => text);
		return { ...kit, harness, published };
	}

	it("sends a status only when the pill changes, not on each blocked re-check", async () => {
		const { harness, clock, pi, published } = await start("tui");
		harness.setResponses([fauxAssistantMessage("driving")]);
		await harness.session.prompt("/orchestrator ship");
		pi().appendEntry(PLAN_STATE_ENTRY, { enabled: true });
		pi().events.emit("subagents:completed", { id: "worker", settleSeq: 1, wakesParent: true });
		for (let check = 0; check < 4; check++) await advance(harness, clock, 30_000);
		expect(published().map((text) => stripVTControlCharacters(text ?? ""))).toEqual([` ${ACTIVE} `]);
		await harness.session.prompt("/orchestrator-watchdog stop");
		expect(published()).toHaveLength(2);
		expect(published()[1]).toBeUndefined();
	});

	it.each(["rpc", "print", "json"] as const)("publishes nothing in %s mode", async (mode) => {
		const { harness, published } = await start(mode);
		harness.setResponses([fauxAssistantMessage("driving")]);
		await harness.session.prompt("/orchestrator ship");
		await harness.session.prompt("/orchestrator-watchdog stop");
		expect(published()).toEqual([]);
	});

	it("publishes nothing in a child session", async () => {
		const { harness, published } = await start("tui", "worker#deadbeef");
		harness.setResponses([fauxAssistantMessage("child")]);
		await harness.session.prompt("/orchestrator ship");
		expect(published()).toEqual([]);
	});
});
