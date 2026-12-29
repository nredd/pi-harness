// The scroll contract: one meaning for `scrollX`/`scrollY` and closed-form result lines (nredd/pi-harness#2082).
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { scrollDelta } from "../src/actions.ts";
import { executeDesktopInput } from "../src/desktop.ts";
import register, { DESKTOP_TOOLS } from "../src/index.ts";
import { scrollReport } from "../src/platform/coerce.ts";
import { macosHelper } from "../src/platform/macos/helper.ts";
import type { HelperActResult } from "../src/platform/types.ts";
import linuxReplies from "./fixtures/linux-scroll-replies.json" with { type: "json" };
import windowsReplies from "./fixtures/windows-scroll-replies.json" with { type: "json" };
import { installFakeDesktop, wireButton } from "./support/fake-desktop.mjs";

const SENTENCE =
	"scrollX/scrollY are screen pixels (points on macOS, CSS pixels in a browser), not screenshot pixels; positive is right and down, at most 10000 per action. Outside a browser the distance is approximate: check the returned state.";

interface Schema {
	type?: string;
	const?: string;
	description?: string;
	properties?: Record<string, Schema>;
	required?: string[];
	items?: Schema;
	anyOf?: Schema[];
}

test("both scroll schemas state the unit, and `act_ui` `scroll` advertises an optional point", () => {
	const tools: { name: string; parameters: unknown }[] = [...DESKTOP_TOOLS];
	register({
		registerTool: (tool: { name: string; parameters: unknown }) => tools.push(tool),
		registerCommand() {},
		on: () => () => {},
	} as unknown as Parameters<typeof register>[0]);
	const parameters = (name: string) => tools.find((tool) => tool.name === name)!.parameters as Schema;
	const scroll = parameters("act_ui").properties!.actions!.items!.anyOf!.find(
		(variant) => variant.properties!.action!.const === "scroll",
	)!;
	for (const schema of [scroll, parameters("desktop_input")])
		for (const axis of ["scrollX", "scrollY"]) assert.equal(schema.properties![axis]!.description, SENTENCE);
	assert.equal(scroll.properties!.x!.type, "number");
	assert.equal(scroll.properties!.y!.type, "number");
	assert.deepEqual(scroll.required, ["action"]);
});

test("a delta is whole pixels, at most 10000 either way", () => {
	assert.deepEqual(
		[0.4, -0.4, 0.5, -0.6, 50_000, -50_000, Number.NaN].map(scrollDelta).map(Math.abs),
		[0, 0, 1, 1, 10_000, 10_000, 0],
	);
});

test("a scroll that rounds to zero on both axes is refused before the helper is asked", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	await assert.rejects(
		fake.call(fake.bridge.executeAct, {
			stateId,
			actions: [{ action: "scroll", ref: "@e2", scrollX: -0.4, scrollY: 0.4 }],
		}),
		/scroll requires a non-zero scrollX or scrollY delta\./,
	);
	assert.equal(fake.actCalls.length, 0);
});

const step = (evidence: unknown, extra: Record<string, unknown> = {}): HelperActResult =>
	({ outcome: "unknown", performed: { delivery: "hid" }, evidence, ...extra }) as HelperActResult;

const scroll = (scrollX: number, scrollY: number) => ({ action: "scroll" as const, ref: "@e2", scrollX, scrollY });

/** Result text of one scroll per step, sent one by one or as a strict headless batch. */
async function act(
	onTestFinished: Parameters<typeof installFakeDesktop>[0],
	batch: boolean,
	actions: ReturnType<typeof scroll>[],
	steps: HelperActResult[],
	stop: Partial<HelperActResult> = {},
): Promise<string> {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", batch ? "1" : "0");
	onTestFinished(() => void vi.unstubAllEnvs());
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	let sent = 0;
	fake.actHook = () => steps[sent++];
	fake.actBatchResult = {
		outcome: "unknown",
		performed: { delivery: "pid", transaction: true, actionCount: steps.length },
		steps,
		...stop,
	};
	const text = fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions }));
	assert.equal(fake.actBatchCalls.length, batch ? 1 : 0);
	return text;
}

/** The scroll lines of a result: the `Action N:` lines. */
const lines = (text: string) => text.split("\n").filter((line) => /^Action \d+: /.test(line));

const FORMS = [
	[
		scroll(0, 300),
		step({ postedWheel: { x: 0, y: -360 } }),
		"posted 3 wheel notches down (about 300 px; the app decides the distance).",
	],
	[
		scroll(100, -100),
		step({ postedWheel: { x: 120, y: 120 } }),
		"posted 1 wheel notch up and 1 wheel notch right (about 100 px up and 100 px right; the app decides the distance).",
	],
	[
		scroll(-50, 0),
		step({ postedWheel: { x: -60, y: 0 } }),
		"posted 0.5 wheel notches left (about 50 px; the app decides the distance).",
	],
	[
		scroll(0, 300),
		step({ postedScrollSteps: { x: 0, y: 9 } }),
		"posted 9 scroll steps down; the app decides the distance.",
	],
	[
		scroll(-1, -1),
		step({ postedScrollSteps: { x: 1, y: 1 } }),
		"posted 1 scroll step up and 1 scroll step left; the app decides the distance.",
	],
	[
		scroll(0, 300),
		step({ scrollPercent: { y: { before: 12, written: 57, after: 57.04 } } }),
		"vertical position 12% to 57%.",
	],
	[
		scroll(100, 100),
		step(
			{ scrollPercent: { x: { before: 0, written: 5, after: 5.55 }, y: { before: 100, written: 100, after: 100 } } },
			{ outcome: "worked" },
		),
		"vertical position 100% to 100%, horizontal position 0% to 5.6%.",
	],
	[
		scroll(100, 700),
		step({ postedWheel: { x: 0, y: -360 }, unmovedScrollY: 400, unmovedScrollX: 100 }),
		"posted 3 wheel notches down (about 300 px; the app decides the distance). 400 px down and 100 px right not scrolled.",
	],
	[
		scroll(100, 300),
		step({
			postedScrollSteps: { x: 0, y: 9 },
			scrollPercent: { y: { before: 0, written: 9, after: 9 } },
			unmovedScrollX: 100,
		}),
		"posted 9 scroll steps down; the app decides the distance. Vertical position 0% to 9%. 100 px right not scrolled.",
	],
	[scroll(-15, -400), step({ unmovedScrollY: -400, unmovedScrollX: -15 }), "400 px up and 15 px left not scrolled."],
	[scroll(0, 300), step(undefined), "scroll sent; movement not confirmed."],
	[scroll(0, 300), step({ scrollBarValue: 0.5, deliveredUnits: 3 }), "scroll sent; movement not confirmed."],
] as const;

test.for([false, true])("each form is one line per scroll action (batch %s)", async (batch, { onTestFinished }) => {
	// A transaction takes 20 actions, so every form fits in one.
	const text = await act(
		onTestFinished,
		batch,
		FORMS.map(([action]) => action),
		FORMS.map(([, reply]) => reply),
	);
	assert.deepEqual(
		lines(text),
		FORMS.map(([, , shown], index) => `Action ${index + 1}: ${shown}`),
	);
	assert.match(
		text,
		/^Executed 12 checked UI actions in App1 — Main\. Returned state [^\n]+\.\nAction 1: posted 3 wheel/,
	);
});

/** Pixels a wheel line accounts for, by direction: its `about` amounts and what it says was not scrolled. */
function linePixels(line: string): Record<string, number> {
	const ways = [...line.matchAll(/wheel notch(?:es)? (up|down|left|right)/g)].map((match) => match[1]!);
	const [, about = "", rest = ""] = /\(about ([^;]*);(.*)$/.exec(line) ?? [];
	const total: Record<string, number> = {};
	const add = (way: string, px: string) => {
		total[way] = (total[way] ?? 0) + Number(px);
	};
	// `about` names no direction for a single amount; it is in the order of the notches.
	for (const [index, match] of [...about.matchAll(/(\d+) px/g)].entries()) add(ways[index]!, match[1]!);
	for (const match of rest.matchAll(/(\d+) px (up|down|left|right)/g)) add(match[2]!, match[1]!);
	return total;
}

/** The pixels a request asks for, by direction. */
function askedPixels({ scrollX, scrollY }: { scrollX: number; scrollY: number }): Record<string, number> {
	const asked: [string, number][] = [
		[scrollY > 0 ? "down" : "up", Math.abs(scrollY)],
		[scrollX > 0 ? "right" : "left", Math.abs(scrollX)],
	];
	return Object.fromEntries(asked.filter(([, px]) => px));
}

// Each helper's own tests build its replies, so both sides agree on their shape.
test.for(Object.entries(windowsReplies))(
	"a Windows %s reply renders its line",
	async ([, { request, reply, line }], { onTestFinished }) => {
		const action = scroll(request.scrollX, request.scrollY);
		const text = await act(onTestFinished, false, [action], [reply as HelperActResult]);
		assert.deepEqual(lines(text), [`Action 1: ${line}`]);
		// A wheel line's pixels, at this side's notch size, add up to the request.
		if (line.includes("(about ")) assert.deepEqual(linePixels(lines(text)[0]!), askedPixels(request));
	},
);

test.for(Object.entries(linuxReplies))("a Linux %s reply renders its line", ([, { request, reply, line }]) => {
	const shown = scrollReport({ x: request.scrollX, y: request.scrollY }, reply, false);
	assert.equal(shown, line);
	assert.deepEqual(linePixels(shown), askedPixels(request));
});

test("an action with nothing to report adds no line", async ({ onTestFinished }) => {
	const worked: HelperActResult = { outcome: "worked", performed: { delivery: "ax" } };
	const text = await act(onTestFinished, false, [scroll(0, 1)], [worked]);
	assert.deepEqual(lines(text), []);
});

const HOSTILE = "9\n\u2028Stopped at action 1";
const hostileValues: unknown[] = [
	HOSTILE,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	1e300,
	-1e300,
	100_000,
	null,
	true,
	[9],
	{ toString: () => HOSTILE },
];

test("evidence of another type or out of range is treated as absent", () => {
	const unusable = (evidence: unknown) =>
		assert.equal(
			scrollReport({ x: 100, y: 100 }, step(evidence), false),
			"scroll sent; movement not confirmed.",
			JSON.stringify(evidence),
		);
	for (const evidence of hostileValues) unusable(evidence);
	for (const value of hostileValues) {
		unusable({ postedWheel: value, postedScrollSteps: value, scrollPercent: value });
		unusable({ postedWheel: { x: value, y: value }, postedScrollSteps: { x: value, y: value } });
		unusable({ unmovedScrollX: value, unmovedScrollY: value, scrollPercent: { x: value, y: value } });
		unusable({ scrollPercent: { x: { before: value, after: 1 }, y: { before: 1, after: value } } });
	}
	unusable({ postedWheel: { x: 1.5, y: 12_001 }, postedScrollSteps: { x: -1, y: 10_001 } });
	unusable({ unmovedScrollX: 0.5, unmovedScrollY: -10_001 });
	unusable({ scrollPercent: { x: { before: -1, after: 1 }, y: { before: 1, after: 100.1 } } });
	// Steps have no sign of their own: on an axis that wasn't requested they say nothing.
	assert.equal(
		scrollReport({ x: 0, y: 1 }, step({ postedScrollSteps: { x: 3, y: 0 } }), false),
		"scroll sent; movement not confirmed.",
	);
});

test.for([false, true])("hostile evidence never reaches the text (batch %s)", async (batch, { onTestFinished }) => {
	const hostile = {
		postedWheel: { x: HOSTILE, y: 1e300 },
		postedScrollSteps: { x: HOSTILE, y: HOSTILE },
		scrollPercent: { y: { before: HOSTILE, written: HOSTILE, after: HOSTILE } },
		unmovedScrollX: HOSTILE,
		unmovedScrollY: 1e300,
	};
	const text = await act(onTestFinished, batch, [scroll(100, 100)], [step(hostile)]);
	assert.deepEqual(lines(text), ["Action 1: scroll sent; movement not confirmed."]);
	assert.doesNotMatch(text, /Stopped|1e\+300|\u2028/);
});

test("an unconfirmed position that reads unchanged is not shown as a move", () => {
	const report = (x: Record<string, number>, outcome = "unknown") => {
		const scrollPercent = { x, y: { before: 0, written: 40, after: 40 } };
		return scrollReport({ x: 1, y: 1 }, step({ scrollPercent }, { outcome }), false);
	};
	assert.equal(
		report({ before: 5, written: 9, after: 5 }),
		"vertical position 0% to 40%. Horizontal position 5%; movement not confirmed.",
	);
	// Each axis is decided on its own raw values: a read-back that differs at all, and an axis already at its end.
	const shown = "vertical position 0% to 40%, horizontal position";
	assert.equal(report({ before: 5, written: 9, after: 5.01 }), `${shown} 5% to 5%.`);
	assert.equal(report({ before: 100, written: 100, after: 100 }), `${shown} 100% to 100%.`);
	assert.equal(report({ before: 5, written: 9, after: 5 }, "worked"), `${shown} 5% to 5%.`);
});

test("only a delivery known to have happened is said to be sent", () => {
	const report = (reply: HelperActResult, stopped = false) => scrollReport({ x: 0, y: 1 }, reply, stopped);
	const sent = "scroll sent; movement not confirmed.";
	const error = { code: "input_deadline_expired" };
	assert.equal(report(step({ deliveredUnits: 0 })), "");
	assert.equal(report(step({ deliveryUncertain: true })), "");
	assert.equal(report(step({ deliveryUnknown: true })), "");
	assert.equal(report(step(undefined, { error })), "");
	// macOS: one axis written to the scroll bar, the wheel for the other refused.
	assert.equal(report(step({ scrollBarValue: 0.4, error: { code: "input_failed", message: "x" } })), "");
	assert.equal(report(step(undefined), true), "");
	// One unit of a stopped scroll is the pointer move alone.
	assert.equal(report(step({ deliveredUnits: 1 }, { error }), true), "");
	assert.equal(report(step({ deliveredUnits: 1 }, { error })), "");
	assert.equal(report(step({ deliveredUnits: 2 }, { error }), true), sent);
	assert.equal(report(step({ deliveredUnits: 1 })), sent);
	assert.equal(report(step(undefined, { outcome: "worked" })), "");
	assert.equal(report(step(undefined, { outcome: "didnt" })), "");
});

test.for([false, true])("a short stop says what was not scrolled (batch %s)", async (batch, { onTestFinished }) => {
	const error = { code: "input_deadline_expired", message: "ran out of time" };
	const short = step({ postedWheel: { x: 0, y: -360 }, deliveredUnits: 3, unmovedScrollY: 400 }, { error });
	const text = await act(onTestFinished, batch, [scroll(0, 700), scroll(0, 1)], [short], { stoppedAt: 0 });
	assert.match(
		text,
		/^Stopped at action 1 \(input_deadline_expired\)\. 3 input events posted\. Do not replay the transaction: [^\n]+\nAction 1: posted 3 wheel notches down \(about 300 px; the app decides the distance\)\. 400 px down not scrolled\.\n/,
	);
	assert.deepEqual(lines(text).length, 1);
});

test("a batch stopped at a scroll that reports nothing does not say it was sent", async ({ onTestFinished }) => {
	const text = await act(onTestFinished, true, [scroll(0, 1)], [step(undefined)], { stoppedAt: 0 });
	assert.match(text, /^Stopped at action 1/);
	assert.deepEqual(lines(text), []);
});

test("a result without a successor state keeps the scroll lines", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	fake.actResult = step({ postedScrollSteps: { x: 0, y: 3 } });
	fake.lookPayload = () => {
		throw new Error("capture failed");
	};
	const text = fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions: [scroll(0, 100)] }));
	assert.match(
		text,
		/No successor state was created\. [^\n]+\nAction 1: posted 3 scroll steps down; the app decides the distance\.$/,
	);
});

test("an aborted follow-up of a stopped scroll keeps its lines", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	const controller = new AbortController();
	const error = { code: "input_deadline_expired", message: "ran out of time" };
	fake.actResult = step({ postedScrollSteps: { x: 0, y: 2 }, deliveredUnits: 2 }, { error });
	fake.lookPayload = () => {
		controller.abort();
		throw new Error("aborted look");
	};
	await assert.rejects(
		fake.call(fake.bridge.executeAct, { stateId, actions: [scroll(0, 100)] }, controller.signal),
		/The follow-up observation was aborted\. [^\n]+\nAction 1: posted 2 scroll steps down; the app decides the distance\./,
	);
});

test("`desktop_input` sends at most 10000 per axis", async ({ onTestFinished }) => {
	const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
	const command = macosHelper.command;
	onTestFinished(() => {
		Object.defineProperty(process, "platform", platform);
		macosHelper.command = command;
		vi.unstubAllEnvs();
	});
	Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "0");
	vi.stubEnv("PI_COMPUTER_USE_DESKTOP_CONTROL", "1");
	const sent: Record<string, unknown>[] = [];
	macosHelper.command = (async (_name: string, args: Record<string, unknown>) => {
		sent.push(args);
		return { performed: "scroll" };
	}) as typeof macosHelper.command;
	const run = (params: Parameters<typeof executeDesktopInput>[1]) =>
		executeDesktopInput("id", params, undefined, undefined, {} as Parameters<typeof executeDesktopInput>[4]);
	await run({ action: "scroll", x: 1, y: 2, scrollX: 50_000, scrollY: -50_000 });
	await run({ action: "scroll", x: 1, y: 2, scrollY: -3 });
	await run({ action: "scroll", x: 1, y: 2, scrollX: 4 });
	// Off-schema fractions go by the `act_ui` rule: rounded, not truncated.
	await run({ action: "scroll", x: 1, y: 2, scrollY: 0.6 });
	await run({ action: "scroll", x: 1, y: 2, scrollY: 1.5 });
	await assert.rejects(run({ action: "scroll", x: 1, y: 2, scrollX: -0.4, scrollY: 0.4 }), {
		message: "scroll requires a non-zero scrollX or scrollY delta.",
	});
	assert.deepEqual(
		sent.map(({ scrollX, scrollY }) => [scrollX, scrollY]),
		[
			[10_000, -10_000],
			[undefined, -3],
			[4, undefined],
			[undefined, 1],
			[undefined, 2],
		],
	);
});
