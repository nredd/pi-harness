import { expect, test } from "vitest";
import { openProbe, splitContext } from "../src/probe.ts";

test("splitContext separates a leading system message from conversation messages", () => {
	expect(
		splitContext({
			messages: [
				{ role: "system", content: "sys" },
				{ role: "user", content: "hi" },
			],
		}),
	).toEqual({
		system: JSON.stringify({ role: "system", content: "sys" }),
		convo: JSON.stringify([{ role: "user", content: "hi" }]),
	});
	expect(splitContext({ messages: [{ role: "user", content: "only" }] })).toEqual({
		system: "",
		convo: JSON.stringify([{ role: "user", content: "only" }]),
	});
});

test("openProbe mounts interactive session, records contexts, captures streams, and reads session", async ({
	onTestFinished,
}) => {
	const probe = await openProbe(
		onTestFinished,
		[
			(pi) => {
				pi.registerCommand("ping", {
					description: "write to stdout and stderr",
					handler: async () => {
						await new Promise<void>((resolve) => {
							process.stdout.write("probe-out\n", () => resolve());
						});
						await new Promise<void>((resolve) => {
							process.stderr.write("probe-err\n", "utf8", () => resolve());
						});
						process.stderr.write("probe-err-nocb\n");
					},
				});
			},
		],
		{ toolNames: [] },
	);

	// Before any turn, session file does not yet exist on disk.
	expect(probe.session()).toContain("[]");

	await probe.host.submit("/ping");
	await probe.host.settle();
	expect(probe.stdout.join("")).toContain("probe-out");
	expect(probe.stderr.join("")).toContain("probe-err");

	probe.answer("PROBE_OK");
	await probe.host.submit("say ok");
	await probe.host.settle();

	expect(probe.screen()).toContain("PROBE_OK");
	expect(probe.flat()).toContain("PROBE_OK");
	expect(probe.requests.length).toBe(1);
	expect(probe.contexts.length).toBe(1);
	expect(probe.session()).toContain("PROBE_OK");
});

test("openProbe restores stream spies if interactive harness creation throws", async ({ onTestFinished }) => {
	const beforeErr = process.stderr.write;
	const beforeOut = process.stdout.write;
	await expect(
		openProbe(onTestFinished, [
			() => {
				throw new Error("boom");
			},
		]),
	).rejects.toThrow("boom");
	expect(process.stderr.write).toBe(beforeErr);
	expect(process.stdout.write).toBe(beforeOut);
});
