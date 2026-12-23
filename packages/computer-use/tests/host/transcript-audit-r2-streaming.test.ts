/** r2 transcript audit: computer-use slash command typed while a turn streams in the stock TUI. */
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { openProbe, splitContext } from "@nredd/pi-test-lib/probe";
import { expect, test, vi } from "vitest";

const { default: registerComputerUse } = (await import(new URL("../../src/index.ts", import.meta.url).href)) as {
	default: ExtensionFactory;
};
const { installFakeDesktop } = (await import(new URL("../support/fake-desktop.mjs", import.meta.url).href)) as {
	installFakeDesktop: (onTestFinished: (fn: () => void | Promise<void>) => void) => Promise<unknown>;
};

vi.setConfig({ testTimeout: 60_000 });

test("computer-use: /computer-use typed mid-stream opens the report without joining the running turn, session or next request", async ({
	onTestFinished,
}) => {
	await installFakeDesktop(onTestFinished);
	const probe = await openProbe(onTestFinished, [registerComputerUse]);
	await probe.host.settle();
	const started = deferred();
	const release = deferred();
	const seen: string[] = [];
	probe.host.harness.setResponses([
		async (context) => {
			seen.push(JSON.stringify(context));
			started.resolve();
			await release.promise;
			return fauxAssistantMessage("first-answer");
		},
		(context) => {
			seen.push(splitContext(context).convo);
			return fauxAssistantMessage("second-answer");
		},
	]);
	const expected = /pi-computer-use configuration/;
	const turn = probe.host.submit("question-r2");
	await started.promise;
	// the stock editor refuses submit while streaming; the session's own prompt path runs extension commands at once
	onTestFinished(() => release.resolve());
	await probe.host.harness.session.prompt("/computer-use");
	await probe.host.settle();
	// The report opens while the turn is still running. Dismiss it after the turn ends.
	expect(probe.flat()).toMatch(expected);
	release.resolve();
	await turn;
	expect(seen[0]).not.toMatch(expected);
	probe.host.input("\x1b");
	await probe.host.settle();
	expect(probe.flat()).not.toMatch(expected);
	await probe.host.submit("follow-up-r2");
	expect(seen[1]).not.toMatch(expected);
	expect(probe.session()).not.toMatch(expected);
	expect(probe.stderr.join("")).toBe("");
});
