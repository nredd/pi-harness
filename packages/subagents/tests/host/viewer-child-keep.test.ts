/**
 * The viewer against a real spawned child: its rows match the same session in the
 * main chat, and the built viewer's controls work on the stock interactive host.
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registerFauxProvider } from "@earendil-works/pi-ai/compat";
import {
	AgentSession,
	type ExtensionAPI,
	ToolExecutionComponent,
	UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { openTranscript, type Transcript } from "@nredd/pi-compact-tools/transcript";
import { configureFauxModels } from "@nredd/pi-test-lib/faux-models";
import { fauxToolCall as call, fauxAssistantMessage, fauxText } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness, type InteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { afterEach, expect, it } from "vitest";
import registerCompactTools from "../../../compact-tools/src/index.ts";
import { isolateStackHome, loadExtension, packageDir } from "./support.ts";

const W = 96;
const EXT = new URL("./fixtures/viewer-ext.mjs", import.meta.url).pathname;
const PROMPT_ZONES = /\x1b\]133;[ABC]\x07/g;

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** Painted rows with styles and blank lines kept. Only running clocks and prompt marks are dropped. */
const stable = (lines: readonly string[]) =>
	lines.map((line) => line.replace(PROMPT_ZONES, "").replace(/\d[\d.]*(ms|s)\b/g, "T"));

/** The main chat container of a stock host. */
function chatOf(root: unknown): { render(width: number): string[] } {
	const seen = new Set<unknown>();
	const walk = (node: any): any => {
		if (!node || typeof node !== "object" || seen.has(node)) return undefined;
		seen.add(node);
		if (node.children?.some?.((c: unknown) => c instanceof ToolExecutionComponent || c instanceof UserMessageComponent))
			return node;
		for (const next of [
			...(node.children ?? []),
			node.child,
			node.content,
			node.component,
			node.viewport,
			node.layout,
		]) {
			const found = walk(next);
			if (found) return found;
		}
		return undefined;
	};
	return walk(root);
}

const calls = (...blocks: Parameters<typeof fauxAssistantMessage>[0] & unknown[]) =>
	fauxAssistantMessage(blocks, { stopReason: "toolUse" });

interface Stage {
	host: InteractiveHarness;
	pi: ExtensionAPI;
	/** Every session bound so far; children come after the parent. */
	sessions: AgentSession[];
	open(sessionManager: AgentSession["sessionManager"], isolated: boolean): Promise<InteractiveHarness>;
	/** The `Agent` call the parent makes. */
	spawn(background: boolean): ReturnType<typeof fauxAssistantMessage>;
}

/** A parent with compact-tools and the built subagents runtime; its child loads its own copies from settings. */
async function stage(isolated: boolean, tuiMode: "regular" | "fullscreen" = "regular"): Promise<Stage> {
	const home = isolateStackHome();
	cleanups.push(home.cleanup);
	const cwd = join(home.root, "repo");
	mkdirSync(cwd);
	writeFileSync(join(cwd, "a.txt"), "alpha\n");
	const faux = registerFauxProvider();
	cleanups.push(() => faux.unregister());
	const boot = join(home.root, "boot");
	mkdirSync(boot);
	const configured = configureFauxModels([faux], boot);
	cleanups.push(configured.clearBridge);
	const models = { modelsJson: configured.modelsJson, fauxProvider: faux, withConfiguredAuth: false };

	const sessions: AgentSession[] = [];
	const bind = AgentSession.prototype.bindExtensions;
	AgentSession.prototype.bindExtensions = function (this: AgentSession, ...args) {
		sessions.push(this);
		return bind.apply(this, args);
	};
	cleanups.push(() => {
		AgentSession.prototype.bindExtensions = bind;
	});

	let pi!: ExtensionAPI;
	const host = await createInteractiveHarness({
		cwd,
		columns: 100,
		rows: 40,
		...models,
		settings: { tuiMode },
		initialActiveToolNames: ["read", "Agent"],
		extensionFactories: [
			registerCompactTools,
			await loadExtension("subagents"),
			(api) => {
				pi = api;
			},
		],
	});
	cleanups.push(() => host.dispose());

	const dir = process.env.PI_CODING_AGENT_DIR!;
	mkdirSync(join(dir, "agents"), { recursive: true });
	const settings = JSON.parse(readFileSync(join(boot, "settings.json"), "utf8"));
	writeFileSync(
		join(dir, "settings.json"),
		JSON.stringify({
			...settings,
			packages: [packageDir("compact-tools")],
			extensions: [...(settings.extensions ?? []), EXT],
		}),
	);
	copyFileSync(join(boot, "models.json"), join(dir, "models.json"));
	writeFileSync(
		join(dir, "agents/worker.md"),
		`---\nname: worker\ndescription: w\nisolated: ${isolated}\n---\nWork.\n`,
	);
	const model = host.harness.getModel();

	return {
		host,
		pi,
		sessions,
		async open(sessionManager, childIsolated) {
			const main = await createInteractiveHarness({
				cwd,
				columns: 100,
				rows: 50,
				...models,
				sessionManager,
				initialActiveToolNames: ["read", "edit", "fancy", "aliased"],
				extensionFactories: [registerCompactTools, ...(childIsolated ? [] : [(await import(EXT)).default])],
			});
			cleanups.push(() => main.dispose());
			await main.settle();
			return main;
		},
		spawn: (background) =>
			calls(
				call("Agent", {
					subagent_type: "worker",
					description: "d",
					prompt: "work",
					model: `${model.provider}/${model.id}`,
					run_in_background: background,
				}),
			),
	};
}

const childTurns = (last: ReturnType<typeof fauxAssistantMessage>) => [
	calls(fauxText("Looking"), call("read", { path: "a.txt" }), call("fancy", {}), call("aliased", {})),
	calls(call("edit", { path: "a.txt", edits: [{ oldText: "alpha", newText: "beta" }] })),
	last,
];

it.each([false, true])(
	"paints a spawned child as the main chat paints that session (isolated=%s)",
	async (isolated) => {
		const s = await stage(isolated);
		const { host } = s;
		let child!: AgentSession;
		const views: Transcript[] = [];
		const attach = () => {
			const view = openTranscript({ session: child, tui: host.tui, host: s.pi });
			views.push(view);
			return view;
		};
		const parentRows = () => stable(chatOf(host.tui).render(W));
		const [first, ...rest] = childTurns(fauxAssistantMessage("CHILD DONE"));
		host.harness.setResponses([
			s.spawn(false),
			() => {
				child = s.sessions.at(-1)!;
				child.subscribe(() =>
					queueMicrotask(() => {
						const before = parentRows();
						attach().render(W);
						expect(parentRows()).toEqual(before);
					}),
				);
				return first!;
			},
			...rest,
			fauxAssistantMessage("PARENT DONE"),
		]);
		await host.submit("go");
		await host.settle();
		expect(child).not.toBe(host.harness.session);
		expect(views.length).toBeGreaterThan(20);
		expect(child.getToolDefinition("fancy") === undefined).toBe(isolated);
		const parent = parentRows();
		const rows = views.map((view) => stable(view.render(W)));
		for (const view of views) view.toggleExpanded();
		const expanded = views.map((view) => stable(view.render(W)));
		for (const view of views) view.dispose();
		expect(parentRows()).toEqual(parent);
		const { sessionManager } = child;
		await host.dispose();

		const main = await s.open(sessionManager, isolated);
		const want = stable(chatOf(main.tui).render(W));
		for (const view of rows) expect(view).toEqual(want);
		main.harness.session.extensionRunner.getUIContext().setToolsExpanded(true);
		const wantExpanded = stable(chatOf(main.tui).render(W));
		// The host reports the toggle below its chat rows.
		expect(wantExpanded.at(-1)).toContain("Tool output: expanded");
		for (const view of expanded) expect(view).toEqual(wantExpanded.slice(0, -2));
	},
	30_000,
);

it.each([
	["regular", false],
	["regular", true],
	["fullscreen", false],
	["fullscreen", true],
] as const)(
	"drives the built viewer over a running child (%s, isolated=%s)",
	async (tuiMode, isolated) => {
		const s = await stage(isolated, tuiMode);
		const { host } = s;
		const long = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n\n");
		const release = join(process.env.PI_CODING_AGENT_DIR!, "release");
		const hold = (command: string) => call("bash", { command });
		const [first, second] = childTurns(fauxAssistantMessage("unused"));
		const child = [
			first!,
			second!,
			// Running until the test releases it, so output can arrive on cue.
			calls(fauxText(long), hold(`while [ ! -e '${release}' ]; do sleep 0.05; done`)),
			calls(fauxText("RELEASED"), hold("sleep 30")),
		];
		const heard: string[] = [];
		host.harness.setResponses([
			s.spawn(true),
			// Parent and child turns interleave; each takes its own next one.
			...Array.from(
				{ length: 8 },
				() => (context: { messages: { role: string; sections?: { preamble?: string } }[] }) => {
					if (!context.messages[0]?.sections?.preamble?.includes("sub-agent"))
						return fauxAssistantMessage("PARENT DONE");
					heard.push(JSON.stringify(context.messages));
					return child.shift() ?? fauxAssistantMessage("CHILD DONE");
				},
			),
		]);
		await host.submit("go");
		await host.settle();
		const screen = () => host.viewport().join("\n");
		const press = async (key: string) => {
			host.input(key);
			await host.settle();
		};
		const until = async (text: string) => {
			for (let i = 0; i < 100 && !screen().includes(text); i++) await new Promise((r) => setTimeout(r, 20));
			await host.settle();
			expect(screen()).toContain(text);
		};
		await until("running command…");
		await press("\x1b[97;6u"); // ctrl+shift+a expands the fleet list
		await until("↓ to manage");
		await press("\x1b[B");
		await press("\x1b[B");
		await press("\r");
		await until("line 59");
		expect(screen()).toContain("Esc close");

		// Scroll to the top of the transcript.
		for (let i = 0; i < 30; i++) await press("\x1b[5~");
		expect(screen()).toContain("work");
		const collapsed = screen();
		await press("\x0f");
		expect(screen()).not.toBe(collapsed);
		// The child's own extension paints its rows; an isolated child has none.
		expect(screen().includes("RESOLVED")).toBe(!isolated);
		await press("\x0f");
		// The read's own output line; the edit diff says "-1 alpha" either way.
		expect(screen()).not.toContain("  alpha");

		if (tuiMode === "fullscreen") {
			const row = host.viewport().findIndex((line) => line.includes("Read a.txt"));
			expect(row, screen()).toBeGreaterThan(0);
			const column = host.viewport()[row]!.indexOf("Read a.txt") + 1;
			await press(`\x1b[<0;${column};${row + 1}M`);
			await press(`\x1b[<0;${column};${row + 1}m`);
			expect(screen()).toContain("  alpha");
		}

		await press("\r");
		await press("go faster");
		await press("\r");
		expect(screen()).not.toContain("✎");

		// Output arriving while scrolled up leaves the text being read in place.
		// Each transcript row on screen, with the terminal row it is on.
		const body = () => host.viewport().flatMap((line, i) => (/Read a\.txt|line \d/.test(line) ? [`${i}${line}`] : []));
		const reading = body();
		writeFileSync(release, "");
		for (let i = 0; i < 100 && heard.length < 4; i++) await new Promise((r) => setTimeout(r, 20));
		await host.settle();
		expect(heard.at(-1)).toContain("go faster");
		expect(body()).toEqual(reading);
		await press("\x1b[F");
		await until("RELEASED");
		await press("x");
		await press("x");
		// The stop controls go once the run has ended.
		for (let i = 0; i < 100 && screen().includes("x stop"); i++) await new Promise((r) => setTimeout(r, 20));
		await host.settle();
		expect(screen()).not.toContain("x stop");
		expect(screen()).toContain("Esc close");
		await press("\x1b");
		expect(screen()).not.toContain("Esc close");
		expect(screen()).toContain("go");
	},
	30_000,
);
