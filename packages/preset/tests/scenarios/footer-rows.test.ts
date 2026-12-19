/** The one-row default and the full footer in the stock host: live, across widths and after a reload. */
import { afterEach, expect, it } from "vitest";
import { FooterFixture, type InteractiveHarness } from "../fixtures/footer.ts";

let fixture: FooterFixture;
afterEach(async () => fixture?.dispose());

const SESSION = { home: true, name: "Draft", columns: 140, turns: [{ age: 5, read: 3000, input: 100 }] };

/** The footer from the project row down at 140, 100, 80, 54 and 30 columns, one `width |row|` line each. */
async function frames(host: InteractiveHarness): Promise<string> {
	const lines: string[] = [];
	for (const width of [140, 100, 80, 54, 30]) {
		host.resize(width, 40);
		await host.settle();
		const screen = host.viewport().map((row) => row.trimEnd());
		const rows = screen.slice(screen.findIndex((row) => row.includes("• Draft"))).filter(Boolean);
		lines.push(...rows.map((row) => `${width} |${row}|`));
	}
	return `\n${lines.join("\n")}\n`;
}

async function reload(host: InteractiveHarness): Promise<void> {
	host.input("/reload");
	host.input("\r");
	await host.settle();
	await fixture.advance(0);
}

const FULL = `
140 |~/project • Draft                                                                        / commands · @ files · ctrl+o tools  STATUS-LINE-OK|
140 |in 100 out 20 read 3.0k hit 96.8% warm cost $0.004 ctx 2.4%/128k                                                                        main|
140 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 50%|
100 |~/project • Draft                                / commands · @ files · ctrl+o tools  STATUS-LINE-OK|
100 |in 100 out 20 read 3.0k hit 96.8% warm cost $0.004 ctx 2.4%/128k                                main|
100 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 50%|
80 |~/project • Draft            / commands · @ files · ctrl+o tools  STATUS-LINE-OK|
80 |in 100 out 20 read 3.0k hit 96.8% warm cost $0.004 ctx 2.4%/128k            main|
80 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 50%|
54 |~/project • Draft           / commands  STATUS-LINE-OK|
54 |↑100 ↓20 R3.0k CH96.8% w $0.004 2.4%/128k         main|
54 |Left: Anth 5h 80% 7d 60% | OAI 7d 50%|
30 |~/project • Draft   / commands|
30 |$0.004 2.4%/128k          main|
30 |Left: Anth 5h 80% 7d 60%|
30 |OAI 7d 50%|
30 |STATUS-LINE-OK|
`;

it("shows one row by default, brings quota back while it is low, and follows the setting live", async () => {
	fixture = new FooterFixture();
	const host = await fixture.start({ ...SESSION, footer: "default" });
	const calm = await frames(host);
	expect(calm).toBe(`
140 |~/project • Draft                                                       / commands · @ files · ctrl+o tools  STATUS-LINE-OK  2.4%/128k  main|
100 |~/project • Draft               / commands · @ files · ctrl+o tools  STATUS-LINE-OK  2.4%/128k  main|
80 |~/project • Draft          / commands · @ files  STATUS-LINE-OK  2.4%/128k  main|
54 |~/project • Draft      STATUS-LINE-OK  2.4%/128k  main|
30 |~/project • Draft   / commands|
30 |2.4%/128k                 main|
30 |STATUS-LINE-OK|
`);
	await reload(host);
	expect(await frames(host)).toBe(calm);

	// One provider drops to 10% left: the quota row returns under the same one row, then leaves again.
	fixture.usage.codex = [30, 90];
	await fixture.advance(60_000);
	expect(await frames(host)).toBe(`
140 |~/project • Draft                                                       / commands · @ files · ctrl+o tools  STATUS-LINE-OK  2.4%/128k  main|
140 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 10%|
100 |~/project • Draft               / commands · @ files · ctrl+o tools  STATUS-LINE-OK  2.4%/128k  main|
100 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 10%|
80 |~/project • Draft          / commands · @ files  STATUS-LINE-OK  2.4%/128k  main|
80 |Quota left: Anthropic 5h 80% weekly 60% | OpenAI weekly 10%|
54 |~/project • Draft      STATUS-LINE-OK  2.4%/128k  main|
54 |Left: Anth 5h 80% 7d 60% | OAI 7d 10%|
30 |~/project • Draft   / commands|
30 |2.4%/128k                 main|
30 |Left: Anth 5h 80% 7d 60%|
30 |OAI 7d 10%|
30 |STATUS-LINE-OK|
`);
	fixture.usage.codex = [30, 50];
	await fixture.advance(60_000);
	expect(await frames(host)).toBe(calm);

	// The setting is read on every repaint.
	const full: Parameters<typeof host.harness.settingsManager.applyOverrides>[0] & { piHarness: unknown } = {
		piHarness: { footer: "full" },
	};
	host.harness.settingsManager.applyOverrides(full);
	expect(await frames(host)).toBe(FULL);
});

it("keeps every row under piHarness.footer full, before and after a reload", async () => {
	fixture = new FooterFixture();
	const host = await fixture.start({ ...SESSION, footer: "full" });
	expect(await frames(host)).toBe(FULL);
	await reload(host);
	expect(await frames(host)).toBe(FULL);
});
