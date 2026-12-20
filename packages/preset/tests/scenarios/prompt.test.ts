/** The empty prompt's shortcuts belong to the footer, never to history or draft text. */
import { CustomEditor } from "@earendil-works/pi-coding-agent";
import { getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { STATUS } from "@nredd/pi-test-lib/terminal";
import { afterEach, expect, it } from "vitest";
import { FooterFixture, type InteractiveHarness } from "../fixtures/footer.ts";

const HINTS = ["/ commands", "@ files", "ctrl+o tools"];
const GUIDE = HINTS.join(" · ");

let fixture: FooterFixture;
afterEach(async () => fixture?.dispose());

/** The project row, found by its session name. */
const row = (host: InteractiveHarness) => (host.viewport().find((line) => line.includes("• Draft")) ?? "").trimEnd();
const screen = (host: InteractiveHarness) => host.viewport().join("\n");

it.each(["regular", "fullscreen"] as const)("keeps native editing and uses only spare space (%s)", async (tuiMode) => {
	fixture = new FooterFixture();
	const host = await fixture.start({ tuiMode, columns: 180, name: "Draft" });
	const ui = host.harness.session.extensionRunner.getUIContext();
	const guided = row(host);
	expect(guided).toMatch(new RegExp(`• Draft {2,}${GUIDE.replace("+", "\\+")} {2}${STATUS}$`));
	expect(visibleWidth(guided)).toBe(180);
	expect(ui.getEditorComponent()).toBeUndefined();
	expect(ui.getEditorText()).toBe("");

	// A draft hides every hint without moving the path or the statuses.
	ui.pasteToEditor("Review 画面 ✨");
	await host.settle();
	expect(screen(host)).not.toContain("/ commands");
	expect(row(host)).toBe(guided.replace(GUIDE, " ".repeat(GUIDE.length)));
	expect(ui.getEditorText()).toBe("Review 画面 ✨");

	// History recall still belongs to the stock editor.
	ui.setEditorText("");
	host.harness.setResponses([fauxAssistantMessage("Done")]);
	await host.submit("Check this");
	host.input("\x1b[A");
	await host.settle();
	expect(ui.getEditorText()).toBe("Check this");
	expect(row(host)).not.toContain("/ commands");
	ui.setEditorText("");
	await host.settle();
	expect(row(host)).toBe(guided);
	expect(screen(host).split(STATUS)).toHaveLength(2);

	// At every width the hints take only spare cells: the draft row is the same row without them.
	const seen = new Set<string>();
	for (let width = 180; width >= 24; width--) {
		host.resize(width, 40);
		ui.setEditorText("draft");
		await host.settle();
		const plain = row(host);
		ui.setEditorText("");
		await host.settle();
		const statuses = plain.endsWith(STATUS) ? `  ${STATUS}` : "";
		const location = plain.slice(0, plain.length - statuses.length).trimEnd();
		const free = width - visibleWidth(location + statuses);
		// Whole hints drop from the right, and each survivor keeps a two-cell gap on both sides.
		const count = HINTS.filter((_, index) => 2 + HINTS.slice(0, index + 1).join(" · ").length <= free).length;
		const shown = HINTS.slice(0, count).join(" · ");
		seen.add(`${count}${statuses && "+statuses"}`);
		expect([width, row(host)]).toEqual([
			width,
			count ? location + " ".repeat(free - shown.length) + shown + statuses : plain,
		]);
	}
	expect([...seen].sort()).toEqual(["0", "0+statuses", "1", "1+statuses", "2+statuses", "3+statuses"]);
	host.resize(180, 40);
	await host.settle();
	expect(row(host)).toBe(guided);

	// Command autocomplete and a dialog each hide the hints, and closing them brings the hints back.
	host.input("/");
	await host.settle();
	expect(ui.getEditorText()).toBe("/");
	expect(screen(host)).not.toContain("/ commands");
	ui.setEditorText("");
	const pick = ui.select("Pick one", ["first", "second"]);
	await host.settle();
	expect(screen(host)).toContain("Pick one");
	expect(screen(host)).not.toContain("/ commands");
	host.input("\x1b");
	expect(await pick).toBeUndefined();
	await host.settle();
	expect(row(host)).toBe(guided);
});

it("lets the working state take over until the agent settles", async () => {
	fixture = new FooterFixture();
	const entered = deferred<void>();
	const release = deferred<void>();
	const host = await fixture.start({
		columns: 180,
		extensionFactories: [
			(pi) => {
				pi.on("message_update", async () => {
					entered.resolve();
					await release.promise;
				});
			},
		],
	});
	host.harness.setResponses([fauxAssistantMessage("Done")]);
	const run = host.harness.session.prompt("Review");
	try {
		await entered.promise;
		await host.settle();
		expect(screen(host)).not.toContain("/ commands");
	} finally {
		release.resolve();
		await run;
	}
	await host.settle();
	expect(screen(host)).toContain(GUIDE);
});

it("tracks remapped and unbound tool keys and yields to custom editors", async () => {
	fixture = new FooterFixture();
	const host = await fixture.start({ columns: 180 });
	const keys = getKeybindings();
	keys.setUserBindings({ "app.tools.expand": "ctrl+y" });
	host.tui.requestRender();
	await host.settle();
	expect(screen(host)).toContain("/ commands · @ files · ctrl+y tools");
	keys.setUserBindings({ "app.tools.expand": [] });
	host.tui.requestRender();
	await host.settle();
	expect(screen(host)).toMatch(new RegExp(` {2}/ commands · @ files {2}${STATUS}`));
	expect(screen(host)).not.toContain("tools");
	const ui = host.harness.session.extensionRunner.getUIContext();
	ui.setEditorComponent((tui, theme, bindings) => new CustomEditor(tui, theme, bindings));
	await host.settle();
	expect(screen(host)).not.toContain("/ commands");
});
