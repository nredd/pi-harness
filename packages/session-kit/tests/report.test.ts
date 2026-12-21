import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { afterEach, describe, expect, it } from "vitest";
import { INSPECTOR_OPEN_EVENT, type InspectorOpenPayload } from "../src/inspector-client.ts";
import { configFor, ScenarioFixture } from "./fixtures/session.ts";

/** Reports go to the inspector when one claims them, and to the unchanged notify otherwise. */
describe("report-style commands", () => {
	let fixture: ScenarioFixture;
	afterEach(async () => {
		await fixture?.shutdown();
		fixture?.cleanup();
	});

	async function run(claim: boolean, commands: string[]) {
		fixture = new ScenarioFixture();
		const notices: string[] = [];
		const opened: Array<{ title: string; body: string }> = [];
		const listener: ExtensionFactory = (pi) => {
			pi.events.on(INSPECTOR_OPEN_EVENT, (raw) => {
				const payload = raw as InspectorOpenPayload;
				if (!claim) return;
				opened.push({ title: payload.title, body: payload.body });
				payload.claim({ update() {}, close() {}, closed: Promise.resolve() });
			});
		};
		const harness = await fixture.start(configFor("loop", "goal", "monitor", "tasks", "watchdog"), {
			kit: { clock: new FakeClock() },
			extra: [listener],
			ui: { notify: (text) => notices.push(text) },
		});
		for (const command of commands) await harness.session.prompt(command);
		return { notices, opened };
	}

	const commands = ["/loop list", "/goal status", "/monitor list"];

	it("opens the inspector and stays off the transcript notices when claimed", async () => {
		const { notices, opened } = await run(true, commands);
		expect(opened.map((o) => o.title)).toEqual(["Loops", "Goal", "Monitors"]);
		expect(notices).toEqual([]);
	});

	it("falls back to notify when nothing claims the report", async () => {
		const { notices, opened } = await run(false, commands);
		expect(opened).toEqual([]);
		expect(notices.length).toBe(commands.length);
	});
});
