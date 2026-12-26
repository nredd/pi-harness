// An `absent` condition holds only on complete evidence: a helper's `gone` needs a successor observation that
// neither shows the condition nor leaves its scope unread, or a proven closure (nredd/pi-harness#1242, #1243).
import assert from "node:assert/strict";
import { afterEach, expect, test, vi } from "vitest";
import { outcomeAfterCheck } from "../src/actions.ts";
import type { VerifiedNodeIdentity } from "../src/node-identity.ts";
import { graftScopedOutline, parseLookResponse, restoreOutline, serializeOutline } from "../src/outline.ts";
import type { PlatformRoot, PlatformWaitForResponse } from "../src/platform/types.ts";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { desktopDetails, terminalDetails } from "./support/tool-details.ts";

afterEach(() => {
	vi.unstubAllEnvs();
});

const UNREAD = { truncated: true };

/** A focused window with the saved root's title but another identity, e.g. a second document named alike. */
const lookalike = () =>
	desktopRoot({ rootRef: "ax:b", windowRef: "ax:b", windowId: 200, title: "Main", zOrder: 0, isFocused: true });

/** A listing the helper could not read completely (`complete: false`), as the macOS backend reports it. */
const partialListing = (roots: PlatformRoot[]) => Object.assign(roots, { complete: false });

test("an inconclusive check keeps the delivery outcome", () => {
	for (const outcome of ["worked", "didnt", "unknown"] as const)
		assert.equal(outcomeAfterCheck(outcome, "inconclusive"), outcome);
});

test("wait_for reports a helper's incomplete gone wait as inconclusive, not timed-out absence", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		fake.tree = [];
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent", timeoutMs: 250 });
	assert.deepEqual(
		[result.details.found, result.details.gone, result.details.timedOut, result.details.inconclusive],
		[false, undefined, true, true],
	);
	assert.equal(result.details.unreadRefs, undefined);
	assert.match(
		fake.text(result),
		/^Inconclusive: the condition is not proven gone: the accessibility tree could not be read completely within 250ms\. Observe or wait again/,
	);
});

test("a present-condition wait ignores the incomplete marker", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	fake.waitFor = async () => ({ found: false, timedOut: true, incomplete: true, nodeCount: 2000 });
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Never", timeoutMs: 250 });
	assert.equal(result.details.inconclusive, undefined);
	assert.match(fake.text(result), /^Timed out after 250ms waiting for condition\./);
});

test.for([
	{
		name: "an unread node anywhere, unscoped",
		tree: () => [wireNode("panel", "AXGroup", "Panel", UNREAD), wireButton("b1", "Other")],
		condition: {},
		unread: ["@e4"],
	},
	{
		name: "an unread scope ancestor",
		tree: () => [
			wireNode("outer", "AXGroup", "Outer", { ...UNREAD, children: [wireNode("inner", "AXGroup", "Inner")] }),
		],
		condition: { scopeRef: "@e3" },
		unread: ["@e2"],
	},
	{
		name: "an unread node inside the scope",
		tree: () => [wireNode("outer", "AXGroup", "Outer", { children: [wireNode("inner", "AXGroup", "Inner", UNREAD)] })],
		condition: { scopeRef: "@e2" },
		unread: ["@e3"],
	},
	{
		name: "an unread exact scope",
		tree: () => [wireNode("outer", "AXGroup", "Outer", UNREAD)],
		condition: { ref: "@e2" },
		unread: ["@e2"],
	},
])(
	"a helper's gone is inconclusive with $name in the successor",
	async ({ tree, condition, unread }, { onTestFinished }) => {
		const fake = await installFakeDesktop(onTestFinished);
		fake.tree = [wireNode("outer", "AXGroup", "Outer", { children: [wireNode("inner", "AXGroup", "Inner")] })];
		const { stateId } = await fake.observe();
		// The Windows UIA wait returns `gone` even when its walk was truncated; only the successor shows the cut.
		fake.waitFor = async () => {
			fake.tree = tree();
			return { found: true, gone: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			...condition,
		});
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
			[false, undefined, true, unread],
		);
		assert.match(
			fake.text(result),
			/^Inconclusive: the condition is not proven gone: 1 node in its scope could not be read \(@e/,
		);
	},
);

test.for([
	{
		name: "an unread node outside the scope",
		tree: () => [
			wireNode("outer", "AXGroup", "Outer", { children: [wireNode("inner", "AXGroup", "Inner")] }),
			wireNode("side", "AXGroup", "Side", UNREAD),
		],
		condition: { scopeRef: "@e3" },
	},
	{
		name: "an unread child of an exact scope",
		tree: () => [wireNode("outer", "AXGroup", "Outer", { children: [wireNode("inner", "AXGroup", "Inner", UNREAD)] })],
		condition: { ref: "@e2" },
	},
	{ name: "a vanished scope", tree: () => [wireButton("b1", "Other")], condition: { scopeRef: "@e3" } },
])("a helper's gone is corroborated with $name", async ({ tree, condition }, { onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireNode("outer", "AXGroup", "Outer", { children: [wireNode("inner", "AXGroup", "Inner")] })];
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		fake.tree = tree();
		return { found: true, gone: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		...condition,
	});
	assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [true, true, undefined]);
	assert.match(fake.text(result), /^Condition disappeared\./);
});

test("a helper's gone is inconclusive while the successor still shows the condition", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	fake.waitFor = async () => ({ found: true, gone: true, nodeCount: 2 });
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
	assert.deepEqual(
		[result.details.found, result.details.inconclusive, result.details.unreadRefs],
		[false, true, undefined],
	);
	assert.match(
		fake.text(result),
		/^Inconclusive: the condition is not proven gone: the successor observation still shows the condition\./,
	);
});

/** Observe a root showing "Go", then act on it with an `absent` expectation. */
async function actExpectingAbsence(
	onTestFinished: Parameters<typeof installFakeDesktop>[0],
	waitFor: (fake: Awaited<ReturnType<typeof installFakeDesktop>>) => Promise<PlatformWaitForResponse>,
) {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	fake.actBatchResult = {
		outcome: "worked",
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	fake.waitFor = async () => await waitFor(fake);
	const result = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [{ action: "press", ref: "@e2" }],
		expect: { text: "Go", until: "absent", timeoutMs: 250 },
	});
	return { fake, result, execution: desktopDetails(result).execution };
}

test("act_ui keeps an incomplete absent check inconclusive instead of failed", async ({ onTestFinished }) => {
	const { fake, result, execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.tree = [];
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	});
	assert.equal(execution.verification?.status, "inconclusive");
	assert.equal(execution.outcome, "worked", "an unproven absence neither confirms nor refutes delivery");
	assert.deepEqual(execution.error, {
		code: "postcondition_inconclusive",
		message:
			"The action was delivered, but its absent postcondition is not proven: the accessibility tree could not be read completely within 250ms.",
	});
	assert.equal(fake.looks.length, 2, "the successor state is still captured");
	assert.ok(desktopDetails(result).capture.stateId);
});

test.for([
	{
		name: "an unread successor",
		tree: () => [wireNode("panel", "AXGroup", "Panel", UNREAD)],
		reason: "1 node in its scope could not be read (@e3)",
	},
	{
		name: "a successor that still shows it",
		tree: () => [wireButton("go", "Go")],
		reason: "the successor observation still shows the condition",
	},
])("act_ui keeps a helper's gone inconclusive with $name", async ({ tree, reason }, { onTestFinished }) => {
	const { execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.tree = tree();
		return { found: true, gone: true, nodeCount: 1 };
	});
	assert.equal(execution.verification?.status, "inconclusive");
	assert.equal(execution.outcome, "worked");
	assert.equal(execution.error?.code, "postcondition_inconclusive");
	assert.equal(
		execution.error?.message,
		`The action was delivered, but its absent postcondition is not proven: ${reason}.`,
	);
});

test("act_ui keeps a corroborated absence verified", async ({ onTestFinished }) => {
	const { execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.tree = [wireButton("b1", "Other")];
		return { found: true, gone: true, nodeCount: 1 };
	});
	assert.equal(execution.verification?.status, "verified");
	assert.equal(execution.error, undefined);
});

test("a proven closure verifies an absence the helper could not confirm", async ({ onTestFinished }) => {
	const { result, execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.listRootsHook = () => [];
		fake.lookPayload = () => {
			throw new Error("capture failed");
		};
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	});
	assert.equal(terminalDetails(result).status, "target_closed");
	assert.equal(execution.verification?.status, "verified");
	assert.equal(execution.outcome, "worked");
	assert.equal(execution.error, undefined, "the closure settles the inconclusive check");
});

test("a proven closure keeps a helper-verified absence verified", async ({ onTestFinished }) => {
	const { result, execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.listRootsHook = () => [];
		fake.lookPayload = () => {
			throw new Error("capture failed");
		};
		return { found: true, gone: true, nodeCount: 1 };
	});
	assert.equal(terminalDetails(result).status, "target_closed");
	assert.equal(execution.verification?.status, "verified");
	assert.equal(execution.error, undefined);
});

test.for([
	{
		name: "a window of the same helper session sharing its window id",
		left: { kind: "window", ref: "wab12-1", title: "Main" },
		status: "target_closed",
	},
	{
		name: "a window of a restarted helper with its window id",
		left: { kind: "window", ref: "wcd34-1", title: "Main" },
		status: "target_closed",
	},
	{
		name: "another sheet of the same helper session sharing its window id",
		left: { kind: "sheet", ref: "wab12-3", title: "Save" },
		status: "target_closed",
	},
	{
		name: "the same sheet listed by a restarted helper",
		left: { kind: "sheet", ref: "wcd34-2", title: "Save" },
		status: "post_action_observation_failed",
	},
] as const)(
	"the closure probe of a sheet with its own native ref reads $name",
	async ({ left, status }, { onTestFinished }) => {
		// An older helper gave a sheet without a CG window of its own its window's id (#1287): a window carrying it is
		// another root, before or after a helper restart; only a sheet re-identifies the saved sheet across one.
		vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
		const sheet = desktopRoot({
			kind: "sheet",
			rootRef: "wab12-2",
			windowRef: "wab12-2",
			windowId: 100,
			title: "Save",
		});
		const listed = desktopRoot({
			kind: left.kind,
			rootRef: left.ref,
			windowRef: left.ref,
			windowId: 100,
			title: left.title,
		});
		const fake = await installFakeDesktop(onTestFinished, { roots: [sheet] });
		fake.tree = [wireButton("go", "Go")];
		const { stateId } = await fake.observe();
		fake.actBatchResult = {
			outcome: "worked",
			performed: { delivery: "ax", transaction: true, actionCount: 1 },
			steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
		};
		fake.waitFor = async () => {
			fake.listRootsHook = () => [listed];
			fake.lookPayload = () => {
				throw new Error("capture failed");
			};
			return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
		};
		const result = await fake.call(fake.bridge.executeAct, {
			stateId,
			actions: [{ action: "press", ref: "@e2" }],
			expect: { text: "Go", until: "absent", timeoutMs: 250 },
		});
		assert.equal(terminalDetails(result).status, status);
	},
);

test("a saved sheet never re-resolves as a restarted helper's window with its window id", async ({
	onTestFinished,
}) => {
	// The saved state keeps the root's kind: after a restart only the window carries the shared legacy id (#1287).
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const sheet = desktopRoot({ kind: "sheet", rootRef: "wab12-2", windowRef: "wab12-2", windowId: 100, title: "Save" });
	const fake = await installFakeDesktop(onTestFinished, { roots: [sheet] });
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	fake.listRootsHook = () => [desktopRoot({ rootRef: "wcd34-1", windowRef: "wcd34-1", windowId: 100, title: "Main" })];
	await expect(
		fake.call(fake.bridge.executeAct, { stateId, actions: [{ action: "press", ref: "@e2" }] }),
	).rejects.toThrow("The current controlled window is no longer available.");
});

test("an inventory the helper could not read completely cannot close the root", async ({ onTestFinished }) => {
	// 129 roots: over the native cap, so only the positive listing answers; the authoritative probe fails closed.
	const many = Array.from({ length: 129 }, (_, index) =>
		desktopRoot({ rootRef: `ax:m${index}`, windowRef: `ax:m${index}`, windowId: 1000 + index, title: `M${index}` }),
	);
	const queries: Array<{ pid?: number; authoritative?: boolean }> = [];
	const { result, execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.listRootsHook = (query: { pid?: number; authoritative?: boolean }) => {
			queries.push(query);
			if (query.authoritative) throw Object.assign(new Error("inventory incomplete"), { code: "inventory_incomplete" });
			return [...fake.roots, ...many];
		};
		fake.lookPayload = () => {
			throw new Error("capture failed");
		};
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	});
	assert.equal(terminalDetails(result).status, "post_action_observation_failed");
	assert.equal(terminalDetails(result).cause, undefined);
	assert.equal(execution.verification?.status, "inconclusive");
	assert.equal(execution.error?.code, "postcondition_inconclusive");
	assert.equal(
		(execution.rootDelta ?? []).some((delta: { change: string }) => delta.change === "closed"),
		false,
	);
	assert.ok(
		queries.length > 0 && queries.every((query) => query.authoritative === true),
		"the closure probe asks for an authoritative listing",
	);
});

test("a partial listing still resolves the existing target", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const many = Array.from({ length: 128 }, (_, index) =>
		desktopRoot({ rootRef: `ax:m${index}`, windowRef: `ax:m${index}`, windowId: 1000 + index, title: `M${index}` }),
	);
	fake.listRootsHook = (query: { authoritative?: boolean }) => {
		if (query.authoritative) throw Object.assign(new Error("inventory incomplete"), { code: "inventory_incomplete" });
		return partialListing([...many, ...fake.roots]);
	};
	const { stateId } = await fake.observe();
	const waited = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go" });
	assert.equal(waited.details.found, true, "the positive listing resolves the observed root");
	assert.equal(fake.looks.at(-1)?.target.windowId, 100);
});

test("a preexisting absence without a successor observation is inconclusive", async ({ onTestFinished }) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		fake.lookPayload = () => {
			throw new Error("capture failed");
		};
		return { found: true, gone: true, nodeCount: 1 };
	};
	const result = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [{ action: "press", ref: "@e2" }],
		expect: { text: "Never shown", until: "absent", timeoutMs: 250 },
	});
	assert.equal(terminalDetails(result).status, "post_action_observation_failed");
	assert.equal(desktopDetails(result).execution.verification?.status, "inconclusive");
	assert.equal(
		desktopDetails(result).execution.error?.message,
		"The action was delivered, but its absent postcondition is not proven: no successor observation could be captured.",
	);
});

test("an inconclusive gone names at most five unread refs", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		fake.tree = Array.from({ length: 6 }, (_, index) => wireNode(`p${index}`, "AXGroup", `P${index}`, UNREAD));
		return { found: true, gone: true, nodeCount: 7 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
	assert.equal(result.details.unreadRefs?.length, 6);
	assert.match(
		fake.text(result),
		/^Inconclusive: the condition is not proven gone: 6 nodes in its scope could not be read \((@e\d+, ){5}\.\.\.\)\./,
	);
});

test("act_ui leaves a failed absent check failed without a successor corroboration check", async ({
	onTestFinished,
}) => {
	const { execution } = await actExpectingAbsence(onTestFinished, async (fake) => {
		fake.tree = [wireNode("panel", "AXGroup", "Panel", UNREAD)];
		return { found: false, timedOut: true, nodeCount: 1 };
	});
	assert.equal(execution.verification?.status, "failed");
	assert.equal(execution.outcome, "didnt");
	assert.equal(execution.error?.code, "postcondition_failed");
});

test("wait_for corroborates on the exact root it waited on, not a modal that opened meanwhile", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	const modal = desktopRoot({
		kind: "dialog",
		rootRef: "ax:modal",
		windowRef: "ax:modal",
		windowId: 200,
		title: "Modal",
		zOrder: 0,
		isFocused: true,
		isModal: true,
	});
	fake.lookPayload = (request: { target: { windowId?: number } }) =>
		lookPayload({
			lookId: `look-${request.target.windowId}`,
			// The modal's complete outline lacks the condition; the waited root still shows it.
			children: request.target.windowId === 200 ? [wireButton("ok", "OK")] : [wireButton("go", "Go")],
			window: { windowId: request.target.windowId ?? 0 },
		});
	fake.waitFor = async () => {
		fake.roots = [{ ...fake.roots[0], isFocused: false }, modal];
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
	assert.equal(fake.looks.at(-1)?.target.windowId, 100, "the successor observes the waited root");
	assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [false, undefined, true]);
	assert.match(fake.text(result), /the successor observation still shows the condition/);
});

test("wait_for keeps a claimed absence inconclusive when its root cannot be observed afterward", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	for (const reply of [
		{ found: true, gone: true, complete: true, nodeCount: 2 },
		{ found: false, timedOut: true, incomplete: true, nodeCount: 2000 },
	]) {
		fake.lookPayload = () => {
			throw new Error("capture failed");
		};
		fake.waitFor = async () => reply;
		const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.observationError],
			[false, undefined, true, "capture failed"],
		);
		assert.equal(result.details.stateId, stateId, "no successor state is created");
		assert.equal(result.details.timedOut, reply.timedOut);
		assert.equal(result.details.nodeCount, reply.nodeCount);
		assert.equal(
			fake.text(result),
			`Inconclusive: the condition is not proven gone: its root could not be observed afterward (capture failed). No successor state was created; state ${stateId} is unchanged. Call find_roots, then observe_ui before treating it as gone.`,
		);
	}
	fake.lookPayload = () => {
		throw "look refused";
	};
	fake.waitFor = async () => ({ found: true, gone: true, complete: true });
	const bare = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
	assert.deepEqual(
		[bare.details.observationError, bare.details.nodeCount, bare.details.timedOut],
		["look refused", undefined, undefined],
	);
	fake.lookPayload = () => {
		throw new Error("capture failed");
	};
	// A decisive timeout or a presence wait has no absence to keep: the failed observation is the error.
	for (const [params, reply] of [
		[{ until: "absent" }, { found: false, timedOut: true, nodeCount: 2 }],
		[{}, { found: true, nodeCount: 2 }],
	] as const) {
		fake.waitFor = async () => reply;
		await assert.rejects(fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", ...params }), /capture failed/);
	}
});

test("a helper's incomplete gone names the unread successor nodes", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		fake.tree = [wireNode("panel", "AXGroup", "Panel", UNREAD)];
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent", timeoutMs: 250 });
	assert.deepEqual([result.details.inconclusive, result.details.unreadRefs], [true, ["@e3"]]);
	assert.match(fake.text(result), /could not be read completely within 250ms/);
});

test("a scope that moved under fresh wire refs is not read as gone", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [
		wireNode("outer", "AXGroup", "Outer", {
			children: [wireNode("inner", "AXGroup", "Inner", { children: [wireButton("t", "Target")] })],
		}),
	];
	const { stateId } = await fake.observe();
	fake.waitFor = async () => {
		// Look-local wire refs: the same scope comes back reparented, so its ancestry key and public ref change.
		fake.tree = [
			wireNode("x1", "AXGroup", "Side", {
				children: [wireNode("x2", "AXGroup", "Inner", { children: [wireButton("x3", "Target")] })],
			}),
		];
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [false, undefined, true]);
	assert.match(
		fake.text(result),
		/^Inconclusive: the condition is not proven gone: its scope could not be matched in the successor observation, which shows the condition elsewhere\./,
	);
});

test.for([
	{ name: "a successor that still shows it", capture: true },
	{ name: "no successor observation", capture: false },
])(
	"an unproven absence after an unknown delivery stays delivery-neutral with $name",
	async ({ capture }, { onTestFinished }) => {
		vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
		const fake = await installFakeDesktop(onTestFinished);
		fake.tree = [wireButton("go", "Go")];
		const { stateId } = await fake.observe();
		fake.actBatchResult = {
			outcome: "unknown",
			performed: { delivery: "ax", transaction: true, actionCount: 1 },
			steps: [{ outcome: "unknown", performed: { delivery: "ax" } }],
		};
		fake.waitFor = async () => {
			if (!capture)
				fake.lookPayload = () => {
					throw new Error("capture failed");
				};
			return { found: true, gone: true, complete: true, nodeCount: 1 };
		};
		const result = await fake.call(fake.bridge.executeAct, {
			stateId,
			actions: [{ action: "press", ref: "@e2" }],
			expect: { text: "Go", until: "absent", timeoutMs: 250 },
		});
		const { execution } = desktopDetails(result);
		assert.equal(execution.verification?.status, "inconclusive");
		assert.equal(execution.outcome, "unknown");
		assert.deepEqual(execution.error, {
			code: "postcondition_inconclusive",
			message: `The absent postcondition is not proven: ${capture ? "the successor observation still shows the condition" : "no successor observation could be captured"}.`,
		});
		if (!capture) {
			// The agent reads the settled outcome: an unknown delivery is never claimed, and no replay is suggested.
			const text = fake.text(result);
			assert.doesNotMatch(text, /action was delivered/);
			assert.match(
				text,
				/^Delivery of the action is unknown, and its source root "App1" — "Main" could not be observed afterward: capture failed\nNo successor state was created\. Do not replay the transaction: call find_roots, then observe_ui to check whether it took effect\.$/,
			);
		}
	},
);

test("a partial listing never substitutes a same-title window for the omitted target", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await fake.observe();
	fake.listRootsHook = () => partialListing([lookalike()]);
	for (const call of [() => fake.observe(), () => fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go" })])
		await assert.rejects(call(), (error: { code?: string; message: string }) => {
			assert.equal(error.code, "inventory_incomplete");
			assert.match(error.message, /incomplete and does not name it; it may still be open/);
			return true;
		});
	fake.listRootsHook = () => partialListing([]);
	await assert.rejects(
		fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go" }),
		/The current controlled window could not be verified: the window listing was incomplete/,
	);
	assert.ok(
		fake.looks.every((look: { target: { windowId?: number } }) => look.target.windowId === 100),
		"no look reached the lookalike",
	);
	// The verified identity still resolves from a partial listing.
	fake.listRootsHook = () => partialListing([lookalike(), ...fake.roots]);
	await fake.observe();
	assert.equal(fake.looks.at(-1)?.target.windowId, 100);
	// A complete listing that lacks the window id still follows a unique exact title, as before.
	fake.listRootsHook = () => [lookalike()];
	await fake.observe();
	assert.equal(fake.looks.at(-1)?.target.windowId, 200);
});

test("observe_ui never binds a saved root ref to a same-title window from a partial listing", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const listed = await fake.call(fake.bridge.executeFind, {});
	const root = /@r\d+/.exec(fake.text(listed))![0];
	fake.listRootsHook = () => partialListing([lookalike()]);
	await assert.rejects(fake.observe({ root }), (error: { code?: string; message: string }) => {
		assert.equal(error.code, "inventory_incomplete");
		assert.match(
			error.message,
			new RegExp(`Root ref '${root}' could not be verified: the window listing was incomplete`),
		);
		return true;
	});
	assert.equal(fake.looks.length, 0);
	// A complete listing keeps the title fallback for a root whose window id changed.
	fake.listRootsHook = () => [lookalike()];
	await fake.observe({ root });
	assert.equal(fake.looks.at(-1)?.target.windowId, 200);
});

test("wait_for never corroborates an absence from a same-title window", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("go", "Go")];
	const { stateId } = await fake.observe();
	// The lookalike's complete outline lacks the condition; only the waited root could corroborate it.
	fake.lookPayload = (request: { target: { windowId?: number } }) =>
		lookPayload({
			lookId: `look-${request.target.windowId}`,
			children: request.target.windowId === 200 ? [wireButton("ok", "OK")] : [wireButton("go", "Go")],
			window: { windowId: request.target.windowId ?? 0 },
		});
	for (const [listing, reason] of [
		[() => partialListing([lookalike()]), /incomplete and does not name it/],
		[() => [lookalike()], /The current controlled window is no longer available/],
	] as const) {
		fake.listRootsHook = undefined;
		fake.waitFor = async () => {
			fake.listRootsHook = listing;
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const looks = fake.looks.length;
		const result = await fake.call(fake.bridge.executeWaitFor, { stateId, text: "Go", until: "absent" });
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive],
			[false, undefined, true],
		);
		assert.match(result.details.observationError ?? "", reason);
		assert.equal(fake.looks.length, looks, "the lookalike is never observed");
	}
});

// --- #1906: Verified native element identity continuity for exact absence ---

const makeIdentity = (token: string, overrides: Partial<VerifiedNodeIdentity> = {}): VerifiedNodeIdentity => ({
	source: "macos-ax-element",
	epoch: "e1",
	rootInstance: "root-1",
	token,
	verified: true,
	...overrides,
});

const identityLook = (
	lookId: string,
	children: ReturnType<typeof wireNode>[],
	rootExtra: Record<string, unknown> = {},
	windowId = 100,
) => ({
	lookId,
	capturedAt: 1,
	window: {
		windowId,
		rootRef: "ax:w1",
		kind: "window",
		framePoints: { x: 0, y: 0, w: 300, h: 200 },
		scaleFactor: 1,
		isModal: false,
		role: "AXWindow",
		subrole: "AXStandardWindow",
	},
	outline: wireNode("w", "AXWindow", "Main", {
		subrole: "AXStandardWindow",
		truncated: false,
		rect: { x: 0, y: 0, w: 300, h: 200 },
		nodeIdentity: makeIdentity("root"),
		...rootExtra,
		children,
	}),
	timings: { captureMs: 0 },
});

const baseIdentityTree = () => [
	wireNode("outer", "AXGroup", "Outer", {
		nodeIdentity: makeIdentity("outer"),
		children: [
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: makeIdentity("inner"),
				children: [wireButton("t", "Target", { nodeIdentity: makeIdentity("target") })],
			}),
		],
	}),
];

async function observeWithLook(
	fake: Awaited<ReturnType<typeof installFakeDesktop>>,
	look: ReturnType<typeof identityLook>,
) {
	fake.lookPayload = () => look;
	return await fake.observe();
}

test("wait_for corroborates absence under budget-cut ancestors with verified identity continuity", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	// Both ancestors (`w`, `outer`) are budget-cut, `inner` has a new wireRef and title (so it drifts to `@e5`),
	// and a sibling lookalike steals `@e3` while showing `"Target"`.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook(
				"look-2",
				[
					wireNode("outer-2", "AXGroup", "Outer", {
						...UNREAD,
						nodeIdentity: makeIdentity("outer"),
						children: [
							wireNode("inner-stolen", "AXGroup", "Inner", {
								nodeIdentity: makeIdentity("lookalike"),
								children: [wireButton("t-other", "Target", { nodeIdentity: makeIdentity("other-target") })],
							}),
							wireNode("inner-real", "AXGroup", "Renamed", {
								nodeIdentity: makeIdentity("inner"),
							}),
						],
					}),
				],
				UNREAD,
			);
		return { found: true, gone: true, complete: true, nodeCount: 4 };
	};
	for (const condition of [{ scopeRef: "@e3" }, { ref: "@e3" }]) {
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			...condition,
		});
		assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [true, true, undefined]);
		assert.match(fake.text(result), /^Condition disappeared\./);
	}
});

test("wait_for detects condition on the verified drifted scope even when a clean lookalike steals its old ref", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer-2", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("fake-inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") }),
						wireNode("real-inner", "AXGroup", "Renamed", {
							nodeIdentity: makeIdentity("inner"),
							children: [wireButton("t-2", "Target", { nodeIdentity: makeIdentity("target") })],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 4 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [false, undefined, true]);
	assert.match(fake.text(result), /the successor observation still shows the condition/);
});

test.for([
	{
		name: "exact ref scope with childrenUnread under a budget-cut ancestor",
		base: () => baseIdentityTree(),
		next: () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
						}),
					],
				}),
			]),
		condition: { ref: "@e3" },
	},
	{
		name: "exact ref on the outline root with childrenUnread",
		base: () => [wireButton("b", "Go", { nodeIdentity: makeIdentity("btn") })],
		next: () =>
			identityLook("look-2", [], {
				childrenUnread: true,
				truncated: false,
			}),
		condition: { ref: "@e1" },
	},
])(
	"wait_for corroborates $name with verified identity continuity",
	async ({ base, next, condition }, { onTestFinished }) => {
		const fake = await installFakeDesktop(onTestFinished);
		const { stateId } = await observeWithLook(fake, identityLook("look-1", base()));
		fake.waitFor = async () => {
			fake.lookPayload = next;
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			...condition,
		});
		assert.deepEqual([result.details.found, result.details.gone, result.details.inconclusive], [true, true, undefined]);
	},
);

test("act_ui corroborates exact absence under a budget-cut ancestor and childrenUnread exact scope with verified identity", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const fake = await installFakeDesktop(onTestFinished);
	fake.actBatchResult = {
		outcome: "worked",
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	for (const [condition, actionRef, baseLook, nextInner] of [
		[
			{ scopeRef: "@e3" },
			"@e4",
			identityLook("look-1", baseIdentityTree()),
			wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") }),
		],
		[
			{ ref: "@e3" },
			"@e3",
			identityLook("look-1", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [wireButton("inner", "Target", { nodeIdentity: makeIdentity("inner") })],
				}),
			]),
			wireButton("inner", "Done", {
				childrenUnread: true,
				truncated: false,
				nodeIdentity: makeIdentity("inner"),
			}),
		],
	] as const) {
		const { stateId } = await observeWithLook(fake, baseLook);
		fake.waitFor = async () => {
			fake.lookPayload = () =>
				identityLook("look-2", [
					wireNode("outer", "AXGroup", "Outer", {
						...UNREAD,
						nodeIdentity: makeIdentity("outer"),
						children: [nextInner],
					}),
				]);
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeAct, {
			stateId,
			actions: [{ action: "press", ref: actionRef }],
			expect: { text: "Target", until: "absent", timeoutMs: 250, ...condition },
		});
		const { execution } = desktopDetails(result);
		assert.equal(execution.verification?.status, "verified");
		assert.equal(execution.error, undefined);
	}
});

test.for([
	{
		name: "lookalike with different token (same role/title/wireRef/path)",
		nextInner: () => wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("other") }),
		expectedUnread: ["@e2"],
	},
	{
		name: "lookalike missing nodeIdentity on successor",
		nextInner: () => wireNode("inner", "AXGroup", "Inner"),
		expectedUnread: ["@e2"],
	},
	{
		name: "lookalike with verified: false",
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: { ...makeIdentity("inner"), verified: false },
			}),
		expectedUnread: ["@e2"],
	},
	{
		name: "different identity source",
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: makeIdentity("inner", { source: "windows-uia-runtime-id" }),
			}),
		expectedUnread: ["@e2"],
	},
	{
		name: "different helper epoch",
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: makeIdentity("inner", { epoch: "e2" }),
			}),
		expectedUnread: ["@e2"],
	},
	{
		name: "different rootInstance",
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: makeIdentity("inner", { rootInstance: "root-2" }),
			}),
		expectedUnread: ["@e2"],
	},
	{
		name: "missing identity on budget-cut ancestor",
		nextOuter: (inner: ReturnType<typeof wireNode>) =>
			wireNode("outer", "AXGroup", "Outer", { ...UNREAD, children: [inner] }),
		expectedUnread: ["@e2"],
	},
	{
		name: "reparented scope under a different cut ancestor",
		nextOuter: (inner: ReturnType<typeof wireNode>) =>
			wireNode("outer-2", "AXGroup", "Outer", {
				...UNREAD,
				nodeIdentity: makeIdentity("outer-replacement"),
				children: [inner],
			}),
		expectedUnread: ["@e2"],
	},
	{
		name: "duplicate nodeIdentity in successor outline",
		nextChildren: () => [
			wireNode("outer", "AXGroup", "Outer", {
				...UNREAD,
				nodeIdentity: makeIdentity("outer"),
				children: [
					wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") }),
					wireNode("dup", "AXGroup", "Dup", { nodeIdentity: makeIdentity("inner") }),
				],
			}),
		],
		expectedUnread: ["@e2"],
	},
	{
		name: "mixed rootInstance in successor outline",
		nextChildren: () => [
			wireNode("outer", "AXGroup", "Outer", {
				...UNREAD,
				nodeIdentity: makeIdentity("outer"),
				children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
			}),
			wireNode("side", "AXGroup", "Side", { nodeIdentity: makeIdentity("side", { rootInstance: "root-2" }) }),
		],
		expectedUnread: ["@e2"],
	},
	{
		name: "consistent different helper epoch across entire successor outline",
		nextLook: () =>
			identityLook(
				"look-2",
				[
					wireNode("outer", "AXGroup", "Outer", {
						...UNREAD,
						nodeIdentity: makeIdentity("outer", { epoch: "e2" }),
						children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner", { epoch: "e2" }) })],
					}),
				],
				{ nodeIdentity: makeIdentity("root", { epoch: "e2" }) },
			),
		expectedUnread: ["@e2"],
	},
	{
		name: "no verified identities anywhere in successor outline",
		nextLook: () =>
			identityLook(
				"look-2",
				[
					wireNode("outer", "AXGroup", "Outer", {
						...UNREAD,
						children: [wireNode("inner", "AXGroup", "Inner")],
					}),
				],
				{ nodeIdentity: undefined },
			),
		expectedUnread: ["@e2"],
	},
])(
	"wait_for stays inconclusive under a budget-cut ancestor for $name",
	async ({ nextInner, nextOuter, nextChildren, nextLook, expectedUnread }, { onTestFinished }) => {
		const fake = await installFakeDesktop(onTestFinished);
		const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
		fake.waitFor = async () => {
			if (nextLook) {
				fake.lookPayload = nextLook;
			} else {
				const inner = nextInner
					? nextInner()
					: wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") });
				const children = nextChildren
					? nextChildren()
					: [
							nextOuter
								? nextOuter(inner)
								: wireNode("outer", "AXGroup", "Outer", {
										...UNREAD,
										nodeIdentity: makeIdentity("outer"),
										children: [inner],
									}),
						];
				fake.lookPayload = () => identityLook("look-2", children);
			}
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			ref: "@e3",
		});
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
			[false, undefined, true, expectedUnread],
		);
	},
);

test("wait_for stays inconclusive when base outline has missing, duplicate, or mixed identities", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const cases = [
		// Missing base identity on inner (current native bridge wire limit).
		identityLook("look-base-missing", [
			wireNode("outer", "AXGroup", "Outer", {
				nodeIdentity: makeIdentity("outer"),
				children: [wireNode("inner", "AXGroup", "Inner")],
			}),
		]),
		// Duplicate base identity.
		identityLook("look-base-dup", [
			...baseIdentityTree(),
			wireNode("dup", "AXGroup", "Dup", { nodeIdentity: makeIdentity("inner") }),
		]),
		// Mixed rootInstance in base.
		identityLook("look-base-mixed", [
			...baseIdentityTree(),
			wireNode("other", "AXGroup", "Other", { nodeIdentity: makeIdentity("other", { rootInstance: "root-2" }) }),
		]),
	];
	for (const baseLook of cases) {
		const { stateId } = await observeWithLook(fake, baseLook);
		fake.waitFor = async () => {
			fake.lookPayload = () =>
				identityLook("look-next", [
					wireNode("outer", "AXGroup", "Outer", {
						...UNREAD,
						nodeIdentity: makeIdentity("outer"),
						children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
					}),
				]);
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			ref: "@e3",
		});
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
			[false, undefined, true, ["@e2"]],
		);
	}
});

test("a verified base scope replaced by a lookalike keeps unrelated unread nodes inconclusive", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") })],
				}),
				wireNode("side", "AXGroup", "Side", { ...UNREAD, nodeIdentity: makeIdentity("side") }),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const unread = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual(
		[unread.details.found, unread.details.inconclusive, unread.details.unreadRefs],
		[false, true, ["@e5"]],
	);

	// And when the condition shows elsewhere while the verified scope is unmatched, report scope_unmatched.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-3", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") })],
				}),
				wireButton("side", "Target", { nodeIdentity: makeIdentity("side") }),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const elsewhere = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([elsewhere.details.found, elsewhere.details.inconclusive], [false, true]);
	assert.match(fake.text(elsewhere), /its scope could not be matched in the successor observation/);
});

test("reparented scope matched by identity checks drifted ref for presence and keeps unread ancestor inconclusive", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer-2", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("fake", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") })],
				}),
				wireNode("side", "AXGroup", "Side", {
					nodeIdentity: makeIdentity("side"),
					children: [
						wireNode("real", "AXGroup", "Moved", {
							nodeIdentity: makeIdentity("inner"),
							children: [wireButton("t2", "Target", { nodeIdentity: makeIdentity("target") })],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 4 };
	};
	const present = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([present.details.found, present.details.inconclusive], [false, true]);
	assert.match(fake.text(present), /the successor observation still shows the condition/);

	// With the condition absent on the reparented node, an unread new ancestor still stays inconclusive.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2b", [
				wireNode("outer-2", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("fake", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") })],
				}),
				wireNode("side", "AXGroup", "Side", {
					...UNREAD,
					nodeIdentity: makeIdentity("side"),
					children: [wireNode("real", "AXGroup", "Moved", { nodeIdentity: makeIdentity("inner") })],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const reparentedUnread = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual(
		[reparentedUnread.details.found, reparentedUnread.details.inconclusive, reparentedUnread.details.unreadRefs],
		[false, true, ["@e5"]],
	);

	// Reparented root matched as a non-root child cannot use the root exemption.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook(
				"look-3",
				[
					wireNode("wrapped", "AXGroup", "Inner", {
						childrenUnread: true,
						truncated: false,
						nodeIdentity: makeIdentity("root"),
					}),
				],
				{ nodeIdentity: makeIdentity("new-root") },
			);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const reparentedRoot = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		ref: "@e1",
	});
	assert.deepEqual(
		[reparentedRoot.details.found, reparentedRoot.details.inconclusive, reparentedRoot.details.unreadRefs],
		[false, true, ["@e5"]],
	);
});

test.for([
	{
		name: "exact ref with truncated (own fields possibly unread) despite verified identity",
		condition: { ref: "@e3" },
		nextInner: () => wireNode("inner", "AXGroup", "Inner", { ...UNREAD, nodeIdentity: makeIdentity("inner") }),
		expectedUnread: ["@e3"],
	},
	{
		name: "exact ref with childrenUnread and isPassword despite verified identity",
		condition: { ref: "@e3" },
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				childrenUnread: true,
				truncated: false,
				isPassword: true,
				nodeIdentity: makeIdentity("inner"),
			}),
		expectedUnread: ["@e2", "@e3"],
	},
	{
		name: "subtree scopeRef with childrenUnread on the scope node despite verified identity",
		condition: { scopeRef: "@e3" },
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				childrenUnread: true,
				truncated: false,
				nodeIdentity: makeIdentity("inner"),
			}),
		expectedUnread: ["@e3"],
	},
	{
		name: "subtree scopeRef with unread descendant despite verified identity",
		condition: { scopeRef: "@e3" },
		nextInner: () =>
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: makeIdentity("inner"),
				children: [wireNode("child", "AXGroup", "Child", { ...UNREAD, nodeIdentity: makeIdentity("child") })],
			}),
		expectedUnread: ["@e5"],
	},
	{
		name: "exact ref with childrenUnread without verified identity",
		condition: { ref: "@e3" },
		nextInner: () => wireNode("inner", "AXGroup", "Inner", { childrenUnread: true, truncated: false }),
		expectedUnread: ["@e2", "@e3"],
	},
])("wait_for stays inconclusive for $name", async ({ condition, nextInner, expectedUnread }, { onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [nextInner()],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		...condition,
	});
	assert.deepEqual(
		[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
		[false, undefined, true, expectedUnread],
	);
});

test("act_ui keeps a lookalike under a budget-cut ancestor inconclusive", async ({ onTestFinished }) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const fake = await installFakeDesktop(onTestFinished);
	fake.actBatchResult = {
		outcome: "worked",
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("lookalike") })],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [{ action: "press", ref: "@e4" }],
		expect: { text: "Target", until: "absent", scopeRef: "@e3", timeoutMs: 250 },
	});
	const { execution } = desktopDetails(result);
	assert.equal(execution.verification?.status, "inconclusive");
	assert.equal(execution.outcome, "worked");
	assert.equal(execution.error?.code, "postcondition_inconclusive");
});

test("helper incomplete waitFor stays inconclusive even with verified identity continuity", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
				}),
			]);
		return { found: false, timedOut: true, incomplete: true, nodeCount: 2000 };
	};
	const result = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		ref: "@e3",
		timeoutMs: 250,
	});
	assert.deepEqual([result.details.found, result.details.inconclusive], [false, true]);
	assert.match(fake.text(result), /could not be read completely within 250ms/);
});

test("outline preserves childrenUnread safely across parse, graft, redaction, and restore", () => {
	const parsed = parseLookResponse({
		lookId: "l1",
		outline: wireNode("w", "AXWindow", "Main", {
			children: [
				wireNode("a", "AXGroup", "A", { childrenUnread: true }),
				wireNode("b", "AXGroup", "B", { childrenUnread: true, truncated: true }),
				wireNode("c", "AXGroup", "C", { childrenUnread: true, truncated: false }),
			],
		}),
	}).parsedOutline!;
	assert.deepEqual(
		parsed.nodes.map((node) => [node.truncated, node.childrenUnread]),
		[
			[false, undefined],
			[true, true],
			[true, undefined],
			[true, true],
		],
	);

	// On Linux (`unmarkedNodesUnread`), omitting `truncated` fails closed even with `childrenUnread: true`.
	const linux = parseLookResponse(
		{
			lookId: "l-linux",
			outline: wireNode("w", "AXWindow", "Main", {
				truncated: false,
				children: [
					wireNode("a", "AXGroup", "A", { childrenUnread: true }),
					wireNode("b", "AXGroup", "B", { childrenUnread: true, truncated: false }),
				],
			}),
		},
		{ unmarkedNodesUnread: true },
	).parsedOutline!;
	assert.deepEqual(
		linux.nodes.map((node) => [node.truncated, node.childrenUnread]),
		[
			[false, undefined],
			[true, undefined],
			[true, true],
		],
	);

	// Restore forces `truncated: true` and strips `childrenUnread` even if tampered JSON omitted `truncated`.
	const serialized = serializeOutline(parsed);
	serialized.root.children[0].truncated = false;
	const restored = restoreOutline(serialized);
	assert.equal(restored.nodes[1].truncated, true);
	assert.equal(restored.nodes[1].childrenUnread, undefined);

	// Malformed non-boolean `truncated` or `childrenUnread` values fail closed on every backend.
	for (const bad of ["true", 1, null]) {
		const malformedTruncated = parseLookResponse({
			lookId: `l-bad-t-${String(bad)}`,
			outline: wireNode("w", "AXWindow", "Main", {
				children: [wireNode("a", "AXGroup", "A", { childrenUnread: true, truncated: bad })],
			}),
		}).parsedOutline;
		assert.deepEqual(
			[malformedTruncated?.nodes[1].truncated, malformedTruncated?.nodes[1].childrenUnread],
			[true, undefined],
		);
		const malformedChildren = parseLookResponse({
			lookId: `l-bad-c-${String(bad)}`,
			outline: wireNode("w", "AXWindow", "Main", {
				children: [wireNode("a", "AXGroup", "A", { childrenUnread: bad, truncated: false })],
			}),
		}).parsedOutline;
		assert.deepEqual(
			[malformedChildren?.nodes[1].truncated, malformedChildren?.nodes[1].childrenUnread],
			[true, undefined],
		);
	}
	const tamperedChildren = serializeOutline(parsed);
	tamperedChildren.root.children[0].truncated = false;
	Object.assign(tamperedChildren.root.children[0], { childrenUnread: "true" });
	const restoredMalformed = restoreOutline(tamperedChildren);
	assert.equal(restoredMalformed.nodes[1].truncated, true);
	assert.equal(restoredMalformed.nodes[1].childrenUnread, undefined);

	// Graft copies `childrenUnread` (implying `truncated: true`), clears it when clean, and redacts it on protected grafts.
	const target = parseLookResponse({
		lookId: "base",
		outline: wireNode("w", "AXWindow", "Main", {
			children: [wireNode("p", "AXGroup", "P", { truncated: true })],
		}),
	}).parsedOutline!;
	const scopedUnread = parseLookResponse({
		lookId: "s1",
		outline: wireNode("p", "AXGroup", "P", { childrenUnread: true, truncated: false }),
	}).parsedOutline!;
	graftScopedOutline(target, "@e2", scopedUnread);
	assert.deepEqual([target.nodes[1].truncated, target.nodes[1].childrenUnread], [true, true]);
	const scopedClean = parseLookResponse({
		lookId: "s2",
		outline: wireNode("p", "AXGroup", "P", { truncated: false }),
	}).parsedOutline!;
	graftScopedOutline(target, "@e2", scopedClean);
	assert.deepEqual([target.nodes[1].truncated, target.nodes[1].childrenUnread], [false, undefined]);

	// Redacting a preserved node strips `childrenUnread` along with `nodeIdentity`.
	const withPreserved = parseLookResponse({
		lookId: "base-p",
		outline: wireNode("w", "AXWindow", "Main", {
			children: [
				wireNode("p", "AXGroup", "P", {
					children: [
						wireNode("old", "AXGroup", "Old", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("old"),
						}),
					],
				}),
			],
		}),
	}).parsedOutline!;
	const scopedProtected = parseLookResponse({
		lookId: "s-prot",
		outline: wireNode("p", "AXGroup", "P", {
			children: [wireNode("sec", "AXSecureTextField", "Password")],
		}),
	}).parsedOutline!;
	graftScopedOutline(withPreserved, "@e2", scopedProtected);
	const oldNode = withPreserved.nodes.find((node) => node.wireRef === "old")!;
	assert.equal(oldNode.unconfirmed, true);
	assert.equal(oldNode.childrenUnread, undefined);
	assert.equal(oldNode.nodeIdentity, undefined);
});

test.for([
	{
		name: "exact ref with childrenUnread whose OCR text box was stripped by dropTextOverProtected",
		nextLook: () =>
			identityLook("look-ocr-self", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
							rect: { x: 10, y: 10, w: 50, h: 20 },
							text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]),
		condition: { ref: "@e3", text: "Target" },
		expectedUnread: ["@e3"],
	},
	{
		name: "exact ref with OCR text under a truncated ancestor with overlapping rect",
		nextLook: () =>
			identityLook("look-ocr-ancestor", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							nodeIdentity: makeIdentity("inner"),
							rect: { x: 10, y: 10, w: 50, h: 20 },
							text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]),
		condition: { ref: "@e3", text: "Target" },
		expectedUnread: ["@e2"],
	},
	{
		name: "exact ref with OCR text under a truncated ancestor missing rect (unknownRegion)",
		nextLook: () =>
			identityLook("look-ocr-unknown-region", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: undefined,
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							nodeIdentity: makeIdentity("inner"),
							rect: { x: 10, y: 10, w: 50, h: 20 },
							text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]),
		condition: { ref: "@e3", text: "Target" },
		expectedUnread: ["@e2"],
	},
	{
		name: "exact ref with unplaced OCR text box under a truncated ancestor",
		nextLook: () =>
			identityLook("look-ocr-no-box-rect", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 200, y: 200, w: 50, h: 20 },
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							nodeIdentity: makeIdentity("inner"),
							text: [{ string: "Target", confidence: 0.9 }],
						}),
					],
				}),
			]),
		condition: { ref: "@e3", text: "Target" },
		expectedUnread: ["@e2"],
	},
	{
		name: "subtree scopeRef with redacted pictureOnly child under a truncated ancestor",
		nextLook: () =>
			identityLook("look-pic-child", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							nodeIdentity: makeIdentity("inner"),
							children: [
								wireNode("pic", "AXImage", "Target", {
									pictureOnly: true,
									nodeIdentity: makeIdentity("pic"),
									rect: { x: 10, y: 10, w: 50, h: 20 },
								}),
							],
						}),
					],
				}),
			]),
		condition: { scopeRef: "@e3", text: "Target" },
		expectedUnread: ["@e2"],
	},
	{
		name: "exact ref value check on a pictureOnly node redacted under a truncated ancestor",
		nextLook: () =>
			identityLook("look-pic-value", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: [
						wireNode("inner", "AXImage", "Target", {
							pictureOnly: true,
							value: "Target",
							nodeIdentity: makeIdentity("inner"),
							rect: { x: 10, y: 10, w: 50, h: 20 },
						}),
					],
				}),
			]),
		condition: { ref: "@e3", value: "Target" },
		expectedUnread: ["@e2"],
	},
])(
	"wait_for refuses unread exemption after dropTextOverProtected redaction for $name",
	async ({ nextLook, condition, expectedUnread }, { onTestFinished }) => {
		const fake = await installFakeDesktop(onTestFinished);
		const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
		fake.waitFor = async () => {
			fake.lookPayload = nextLook;
			return { found: true, gone: true, complete: true, nodeCount: 3 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			until: "absent",
			...condition,
		});
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
			[false, undefined, true, expectedUnread],
		);
	},
);

test("act_ui refuses unread exemption when dropTextOverProtected strips OCR text on childrenUnread exact scope", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const fake = await installFakeDesktop(onTestFinished);
	fake.actBatchResult = {
		outcome: "worked",
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	const { stateId } = await observeWithLook(
		fake,
		identityLook("look-1", [
			wireNode("outer", "AXGroup", "Outer", {
				nodeIdentity: makeIdentity("outer"),
				children: [
					wireButton("inner", "Go", {
						nodeIdentity: makeIdentity("inner"),
						text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
					}),
				],
			}),
		]),
	);
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireButton("inner", "Go", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
							text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const result = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [{ action: "press", ref: "@e3" }],
		expect: { ref: "@e3", text: "Target", until: "absent", timeoutMs: 250 },
	});
	const { execution } = desktopDetails(result);
	assert.equal(execution.verification?.status, "inconclusive");
	assert.equal(execution.outcome, "worked");
	assert.equal(execution.error?.code, "postcondition_inconclusive");
});

test("dropTextOverProtected redaction outside scope or on role-only checks does not block verified exemption", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	// OCR redaction on a sibling outside `inner` does not block `text` absence on `inner`.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 0, y: 0, w: 300, h: 200 },
					children: [
						wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") }),
						wireNode("side", "AXGroup", "Side", {
							nodeIdentity: makeIdentity("side"),
							text: [{ string: "Other", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const siblingRedacted = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual(
		[siblingRedacted.details.found, siblingRedacted.details.gone, siblingRedacted.details.inconclusive],
		[true, true, undefined],
	);
	const exactSiblingRedacted = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[exactSiblingRedacted.details.found, exactSiblingRedacted.details.gone, exactSiblingRedacted.details.inconclusive],
		[true, true, undefined],
	);

	// A role-only check does not depend on redacted OCR text boxes, so verified continuity still corroborates.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-3", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
							text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const roleOnly = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		role: "AXButton",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[roleOnly.details.found, roleOnly.details.gone, roleOnly.details.inconclusive],
		[true, true, undefined],
	);
});

test("reparented clean scope checks lookalike at original ref and supports value/role drifted checks", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(
		fake,
		identityLook("look-1", [
			wireNode("outer", "AXGroup", "Outer", {
				nodeIdentity: makeIdentity("outer"),
				children: [wireButton("inner", "Inner", { value: "old", nodeIdentity: makeIdentity("inner") })],
			}),
		]),
	);
	// Reparented clean `real` matched by identity (`verifiedContinuity: false`) while a lookalike steals `@e3` with `"Target"`.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-2", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireButton("fake", "Inner", {
							nodeIdentity: makeIdentity("lookalike"),
							children: [wireButton("t-fake", "Target", { nodeIdentity: makeIdentity("t-fake") })],
						}),
					],
				}),
				wireNode("side", "AXGroup", "Side", {
					nodeIdentity: makeIdentity("side"),
					children: [wireButton("real", "Moved", { nodeIdentity: makeIdentity("inner") })],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 4 };
	};
	const stolen = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([stolen.details.found, stolen.details.inconclusive], [false, true]);
	assert.match(fake.text(stolen), /the successor observation still shows the condition/);

	// Verified drifted scope corroborates `value` and `role`-only checks even when a lookalike steals `@e3` with the old value/role.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-3", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireButton("fake", "Inner", { value: "old", nodeIdentity: makeIdentity("lookalike") }),
						wireNode("real", "AXStaticText", "Moved", { value: "new", nodeIdentity: makeIdentity("inner") }),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const byValue = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		value: "old",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[byValue.details.found, byValue.details.gone, byValue.details.inconclusive],
		[true, true, undefined],
	);
	const byRole = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		role: "AXButton",
		until: "absent",
		scopeRef: "@e3",
	});
	assert.deepEqual([byRole.details.found, byRole.details.gone, byRole.details.inconclusive], [true, true, undefined]);
});

test("whitespace-padded nodeIdentity and malformed truncated stay inconclusive end-to-end in wait_for", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	for (const [nextInner, expectedUnread] of [
		[
			wireNode("inner", "AXGroup", "Inner", {
				nodeIdentity: { ...makeIdentity("inner"), token: " inner " },
			}),
			["@e2"],
		],
		[
			wireNode("inner", "AXGroup", "Inner", {
				childrenUnread: true,
				truncated: "true",
				nodeIdentity: makeIdentity("inner"),
			}),
			["@e3"],
		],
	] as const) {
		fake.waitFor = async () => {
			fake.lookPayload = () =>
				identityLook("look-2", [
					wireNode("outer", "AXGroup", "Outer", {
						...UNREAD,
						nodeIdentity: makeIdentity("outer"),
						children: [nextInner],
					}),
				]);
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			ref: "@e3",
		});
		assert.deepEqual(
			[result.details.found, result.details.inconclusive, result.details.unreadRefs],
			[false, true, expectedUnread],
		);
	}
});

test("expand_ui graft feeds verified nodeIdentity into wait_for and stays inconclusive when graft omits it", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(
		fake,
		identityLook("look-1", [wireNode("outer", "AXGroup", "Outer", { ...UNREAD, nodeIdentity: makeIdentity("outer") })]),
	);
	fake.lookPayload = () => ({
		lookId: "look-expand",
		capturedAt: 1,
		window: {
			windowId: 100,
			rootRef: "ax:w1",
			kind: "window",
			framePoints: { x: 0, y: 0, w: 300, h: 200 },
			scaleFactor: 1,
			isModal: false,
			role: "AXWindow",
			subrole: "AXStandardWindow",
		},
		outline: wireNode("outer", "AXGroup", "Outer", {
			truncated: false,
			nodeIdentity: makeIdentity("outer"),
			children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
		}),
		timings: { captureMs: 0 },
	});
	await fake.call(fake.bridge.executeExpandUi, { stateId, ref: "@e2" });
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-after-expand", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const verified = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[verified.details.found, verified.details.gone, verified.details.inconclusive],
		[true, true, undefined],
	);

	// When a scoped graft omits `nodeIdentity` on the expanded child, `wait_for` stays inconclusive under a cut ancestor.
	const { stateId: stateId2 } = await observeWithLook(
		fake,
		identityLook("look-1b", [
			wireNode("outer", "AXGroup", "Outer", { ...UNREAD, nodeIdentity: makeIdentity("outer") }),
		]),
	);
	fake.lookPayload = () => ({
		lookId: "look-expand-no-id",
		capturedAt: 1,
		window: {
			windowId: 100,
			rootRef: "ax:w1",
			kind: "window",
			framePoints: { x: 0, y: 0, w: 300, h: 200 },
			scaleFactor: 1,
			isModal: false,
			role: "AXWindow",
			subrole: "AXStandardWindow",
		},
		outline: wireNode("outer", "AXGroup", "Outer", {
			truncated: false,
			nodeIdentity: makeIdentity("outer"),
			children: [wireNode("inner", "AXGroup", "Inner")],
		}),
		timings: { captureMs: 0 },
	});
	await fake.call(fake.bridge.executeExpandUi, { stateId: stateId2, ref: "@e2" });
	const unverified = await fake.call(fake.bridge.executeWaitFor, {
		stateId: stateId2,
		text: "Target",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[unverified.details.found, unverified.details.gone, unverified.details.inconclusive, unverified.details.unreadRefs],
		[false, undefined, true, ["@e2"]],
	);
});

test.for([
	{
		name: "protected base scope flipping to readable childrenUnread exact scope",
		baseTree: () => [
			wireNode("outer", "AXGroup", "Outer", {
				nodeIdentity: makeIdentity("outer"),
				children: [wireNode("inner", "AXSecureTextField", "Secret", { nodeIdentity: makeIdentity("inner") })],
			}),
		],
		nextLook: () =>
			identityLook("look-flip-1", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("inner", "AXGroup", "Inner", {
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
						}),
					],
				}),
			]),
		expectedUnread: ["@e2", "@e3"],
	},
	{
		name: "readable base scope flipping to protected under a truncated ancestor",
		baseTree: () => baseIdentityTree(),
		nextLook: () =>
			identityLook("look-flip-2", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXSecureTextField", "Secret", { nodeIdentity: makeIdentity("inner") })],
				}),
			]),
		expectedUnread: ["@e2"],
	},
	{
		name: "protected ancestor on successor with truncated marker",
		baseTree: () => baseIdentityTree(),
		nextLook: () =>
			identityLook("look-prot-anc", [
				wireNode("outer", "AXSecureTextField", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
				}),
			]),
		expectedUnread: ["@e2"],
	},
	{
		name: "protected ancestor on base flipping to readable truncated ancestor on successor",
		baseTree: () => [
			wireNode("outer", "AXSecureTextField", "Outer", {
				nodeIdentity: makeIdentity("outer"),
				children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
			}),
		],
		nextLook: () =>
			identityLook("look-prot-anc-flip", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					children: [wireNode("inner", "AXGroup", "Inner", { nodeIdentity: makeIdentity("inner") })],
				}),
			]),
		expectedUnread: ["@e2"],
	},
])(
	"wait_for refuses unread exemption on protected chain or flip: $name",
	async ({ baseTree, nextLook, expectedUnread }, { onTestFinished }) => {
		const fake = await installFakeDesktop(onTestFinished);
		const { stateId } = await observeWithLook(fake, identityLook("look-1", baseTree()));
		fake.waitFor = async () => {
			fake.lookPayload = nextLook;
			return { found: true, gone: true, complete: true, nodeCount: 2 };
		};
		const result = await fake.call(fake.bridge.executeWaitFor, {
			stateId,
			text: "Target",
			until: "absent",
			ref: "@e3",
		});
		assert.deepEqual(
			[result.details.found, result.details.gone, result.details.inconclusive, result.details.unreadRefs],
			[false, undefined, true, expectedUnread],
		);
	},
);

test("wait_for catches transitive pictureOnly redaction, protected pictureOnly exact role check, and Linux non-own OCR text", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const { stateId } = await observeWithLook(fake, identityLook("look-1", baseIdentityTree()));
	// Sibling `pic` overlaps truncated `outer`, gets redacted, joins `regions`, and strips `inner`'s non-overlapping OCR box.
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-transitive", [
				wireNode("outer", "AXGroup", "Outer", {
					...UNREAD,
					nodeIdentity: makeIdentity("outer"),
					rect: { x: 0, y: 0, w: 20, h: 20 },
					children: [
						wireNode("pic", "AXImage", "Badge", {
							pictureOnly: true,
							nodeIdentity: makeIdentity("pic"),
							rect: { x: 10, y: 10, w: 100, h: 20 },
						}),
						wireNode("inner", "AXGroup", "Inner", {
							nodeIdentity: makeIdentity("inner"),
							rect: { x: 80, y: 10, w: 40, h: 20 },
							text: [{ string: "Target", confidence: 0.9, rect: { x: 80, y: 10, w: 40, h: 20 } }],
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 3 };
	};
	const transitive = await fake.call(fake.bridge.executeWaitFor, {
		stateId,
		text: "Target",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[transitive.details.found, transitive.details.inconclusive, transitive.details.unreadRefs],
		[false, true, ["@e2"]],
	);

	// A `pictureOnly` exact scope with `childrenUnread: true` is redacted to `[protected]` and stays inconclusive even for a role-only check.
	// Re-observe because the redacted `pic` in `look-transitive` triggered `#1924` revocation of `stateId`.
	const { stateId: picState } = await observeWithLook(fake, identityLook("look-pic-base", baseIdentityTree()));
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook("look-pic-role", [
				wireNode("outer", "AXGroup", "Outer", {
					nodeIdentity: makeIdentity("outer"),
					children: [
						wireNode("inner", "AXImage", "Icon", {
							pictureOnly: true,
							childrenUnread: true,
							truncated: false,
							nodeIdentity: makeIdentity("inner"),
						}),
					],
				}),
			]);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const picRole = await fake.call(fake.bridge.executeWaitFor, {
		stateId: picState,
		role: "AXButton",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[picRole.details.found, picRole.details.inconclusive, picRole.details.unreadRefs],
		[false, true, ["@e3"]],
	);

	// Linux `{ ownValueText: true, unmarkedNodesUnread: true }`: non-matching OCR box `"Target"` is dropped and blocks exemption.
	fake.parseOptions = { ownValueText: true, unmarkedNodesUnread: true };
	const { stateId: linuxState } = await observeWithLook(
		fake,
		identityLook("look-linux-base", baseIdentityTree(), { truncated: false }),
	);
	fake.waitFor = async () => {
		fake.lookPayload = () =>
			identityLook(
				"look-linux-next",
				[
					wireNode("outer", "AXGroup", "Outer", {
						truncated: true,
						nodeIdentity: makeIdentity("outer"),
						rect: { x: 0, y: 0, w: 300, h: 200 },
						children: [
							wireNode("inner", "AXGroup", "Inner", {
								truncated: false,
								value: "Other",
								nodeIdentity: makeIdentity("inner"),
								rect: { x: 10, y: 10, w: 50, h: 20 },
								text: [{ string: "Target", confidence: 0.9, rect: { x: 10, y: 10, w: 50, h: 20 } }],
							}),
						],
					}),
				],
				{ truncated: false },
			);
		return { found: true, gone: true, complete: true, nodeCount: 2 };
	};
	const linuxResult = await fake.call(fake.bridge.executeWaitFor, {
		stateId: linuxState,
		text: "Target",
		until: "absent",
		ref: "@e3",
	});
	assert.deepEqual(
		[linuxResult.details.found, linuxResult.details.inconclusive, linuxResult.details.unreadRefs],
		[false, true, ["@e2"]],
	);
});
