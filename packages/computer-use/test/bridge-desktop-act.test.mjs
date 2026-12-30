// `act_ui` desktop transactions: batching, `expect`, root-delta refs, terminal results and the foreground modal note (nredd/pi-harness#712, Refs #645).
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { currentPlatformBackend } from "../src/platform/index.ts";
import { desktopRoot, installFakeDesktop, wireButton } from "../tests/support/fake-desktop.mjs";

afterEach(() => {
	vi.unstubAllEnvs();
});

/** `observed` options for the Windows backend, or Linux, which require an executable identity. */
function windowsDesktop(platform = "windows") {
	const root = desktopRoot({ appId: "fixture-app.exe" });
	const identity = { appName: root.appName, appId: root.appId, pid: root.pid };
	return {
		platform,
		roots: [root],
		setup: (fake) => {
			fake.apps = [{ ...identity, isFrontmost: true }];
			fake.frontmost = { ...identity, windowId: root.windowId, rootRef: root.rootRef };
		},
	};
}

/**
 * Install the fake desktop, observe its window and return an `act` shortcut.
 * @param {(fn: () => void | Promise<void>) => void} onTestFinished Vitest cleanup registrar.
 * @param {object} [options] `installFakeDesktop` options; `setup(fake)` runs before the observation.
 * @returns {Promise<object>} `{ fake, stateId, act }`; `act(actions, extra)` runs `act_ui` on the observed state.
 * @throws {Error} When the observation fails.
 */
async function observed(onTestFinished, options = {}) {
	const fake = await installFakeDesktop(onTestFinished, options);
	options.setup?.(fake);
	const { stateId } = await fake.observe();
	return {
		fake,
		stateId,
		act: (actions, extra = {}, signal) => fake.call(fake.bridge.executeAct, { stateId, actions, ...extra }, signal),
	};
}

const press = { action: "press", ref: "@e2" };

const RAN = " Action 1 ran before it and may have delivered input.";
const AGAIN = "Do not replay the transaction: call find_roots, then observe_ui to check whether it took effect.";

test("a step the helper reports as didnt stops the transaction and only the executed steps are counted", async ({
	onTestFinished,
}) => {
	const { fake, act } = await observed(onTestFinished);
	fake.actResult = { outcome: "didnt", performed: { delivery: "pid" } };
	const result = await act([press, press, press]);
	assert.equal(fake.actCalls.length, 1, "later steps are not dispatched after a didnt");
	assert.equal(result.details.execution.outcome, "didnt");
	assert.equal(result.details.execution.actionCount, 1);
	assert.match(
		fake.text(result),
		/^Stopped at action 1; whether the transaction was delivered is unknown\. Do not replay the transaction: check state [\w-]+ for whether it took effect before retrying it\./,
	);
});

test.for([
	{ code: "app_blocked", evidence: undefined, posted: "" },
	{ code: "app_blocked", evidence: { postedUnits: 1 }, posted: " 1 key pair posted." },
	{ code: "input_deadline_expired", evidence: { postedUnits: 2 }, posted: " 2 key pairs posted." },
	...["focus_not_acquired", "target_not_editable", "invalid_request"].map((code) => ({
		code,
		evidence: undefined,
		posted: "",
		platform: "windows",
	})),
])(
	"keyboard stop ($code, $posted) keeps the completed prefix and does not retry",
	async ({ code, evidence, posted, platform }, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished, platform === "windows" ? windowsDesktop() : {});
		const { HelperCommandError } = await import("../src/platform/macos/helper.ts");
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			if (fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "pid" } };
			throw new HelperCommandError("keyboard stop fixture", code, evidence);
		};
		const result = await act([press, { action: "keypress", ref: "@e2", keys: ["tab", "tab", "enter"] }, press]);
		const { execution } = result.details;
		assert.equal(fake.actCalls.length, 2);
		assert.equal(execution.stoppedAt, 1);
		assert.deepEqual(
			execution.steps.map(({ outcome }) => outcome),
			["worked", "didnt"],
		);
		assert.deepEqual(execution.steps[1].evidence, evidence);
		assert.equal(execution.error.code, code);
		// Only the delivery-stop codes report a posted count.
		const detail =
			code === "app_blocked" || code === "input_deadline_expired"
				? `.${posted}`
				: "; whether the transaction was delivered is unknown.";
		// The Windows cases add their fixed guidance between the prefix note and the replay warning.
		assert.ok(fake.text(result).startsWith(`Stopped at action 2 (${code})${detail}${RAN}`));
		assert.match(fake.text(result), / Do not replay the transaction:/);
	},
);

test.for([
	{ units: 1, posted: "1 input event posted." },
	{ units: 3, posted: "3 input events posted." },
])(
	"a step stopped after posting part of its input ends the transaction as unknown ($units)",
	async ({ units, posted }, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished);
		const error = { code: "foreground_required", message: "Refusing XTEST delivery" };
		const results = [
			{ outcome: "worked", performed: { delivery: "hid" } },
			{ outcome: "unknown", performed: { delivery: "hid" }, error, evidence: { deliveredUnits: units } },
		];
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			return results.shift() ?? { outcome: "worked", performed: { delivery: "hid" } };
		};
		const result = await act([press, { action: "typeText", ref: "@e2", text: "abc" }, press]);
		const { execution } = result.details;
		assert.equal(fake.actCalls.length, 2, "the next action is not dispatched after a partial delivery");
		assert.equal(execution.outcome, "unknown");
		assert.equal(execution.stoppedAt, 1);
		assert.deepEqual(execution.error, error);
		assert.deepEqual(execution.evidence, { deliveredUnits: units });
		assert.ok(
			fake
				.text(result)
				.startsWith(`Stopped at action 2 (foreground_required). ${posted}${RAN} Do not replay the transaction:`),
		);
	},
);

test.for([
	{ first: true, count: 3 },
	{ first: false, count: 3 },
	{ first: false, count: 2 },
])(
	"a reply lost after submission is unknown and ends the transaction (first step: $first, actions: $count)",
	async ({ first, count }, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished);
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			if (!first && fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "hid" } };
			throw Object.assign(new Error("Helper command 'act' timed out after 15000ms."), { code: "reply_lost" });
		};
		// `count: 2` loses the reply of the last action: there is nothing after it to skip, the stop is still recorded.
		const result = await act(Array(count).fill(press));
		const { execution } = result.details;
		const at = first ? 0 : 1;
		assert.equal(fake.actCalls.length, at + 1, "nothing after the lost reply is dispatched");
		assert.equal(execution.outcome, "unknown");
		assert.equal(execution.stoppedAt, at);
		assert.equal(execution.steps[at].outcome, "unknown");
		assert.deepEqual(execution.evidence, { deliveryUncertain: true });
		assert.equal(execution.error.code, "reply_lost");
		assert.ok(
			fake
				.text(result)
				.startsWith(
					`Stopped at action ${at + 1} (reply_lost). More input may have been delivered.${first ? "" : RAN} Do not replay the transaction:`,
				),
		);
	},
);

test("a strict-headless batch whose reply was lost is unknown without inventing a step index", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake, act } = await observed(onTestFinished);
	currentPlatformBackend.actBatch = async (requests) => {
		fake.actBatchCalls.push(requests);
		throw Object.assign(new Error("Helper command 'actBatch' timed out after 15000ms."), { code: "reply_lost" });
	};
	const result = await act([press, press]);
	const { execution } = result.details;
	assert.equal(fake.actBatchCalls.length, 1);
	assert.equal(execution.outcome, "unknown");
	assert.equal(execution.stoppedAt, undefined);
	assert.deepEqual(execution.steps, []);
	assert.equal(execution.error.code, "reply_lost");
	assert.deepEqual(execution.evidence, { deliveryUncertain: true });
	assert.ok(
		fake
			.text(result)
			.startsWith("Stopped (reply_lost). More input may have been delivered. Do not replay the transaction:"),
	);
	// Any other batch failure still escapes as an error.
	currentPlatformBackend.actBatch = async () => {
		throw new Error("batch refused");
	};
	const { stateId } = await fake.observe();
	await assert.rejects(() => fake.call(fake.bridge.executeAct, { stateId, actions: [press] }), /batch refused/);
});

test("an abort after a lost reply keeps the unknown stop instead of a bare abort", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	const abort = new AbortController();
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		abort.abort();
		throw Object.assign(new Error("Operation aborted."), { code: "reply_lost" });
	};
	await assert.rejects(
		() => act([press, press], {}, abort.signal),
		(error) => {
			assert.ok(
				error.message.startsWith(
					"Stopped at action 1 (reply_lost). More input may have been delivered. The follow-up observation was aborted. Do not replay the transaction: call find_roots, then observe_ui to check whether it took effect.",
				),
				error.message,
			);
			assert.equal(error.code, "reply_lost");
			assert.equal(error.execution.outcome, "unknown");
			assert.deepEqual(error.execution.evidence, { deliveryUncertain: true });
			return true;
		},
	);
	assert.equal(fake.actCalls.length, 1);
});

test("a stopped setText is not upgraded to worked by a matching observed value", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	const error = { code: "foreground_required", message: "Refusing XTEST delivery" };
	fake.actResult = { outcome: "unknown", performed: { delivery: "hid" }, error, evidence: { deliveredUnits: 5 } };
	fake.tree = [wireButton("b1", "Go", { value: "typed" })];
	const result = await act([{ action: "setText", ref: "@e2", text: "typed" }]);
	assert.equal(result.details.execution.outcome, "unknown");
	assert.deepEqual(result.details.execution.error, error);
});

test("a stop that left input held names the unconfirmed release", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	fake.actResult = {
		outcome: "unknown",
		performed: { delivery: "hid" },
		error: { code: "foreground_required", message: "focus moved" },
		evidence: { deliveredUnits: 0, deliveryUncertain: true, unconfirmedReleases: ["keycode 37"] },
	};
	const result = await act([press, press]);
	assert.equal(fake.actCalls.length, 1);
	assert.ok(
		fake
			.text(result)
			.startsWith(
				"Stopped at action 1 (foreground_required). 0 input events posted. More input may have been delivered. Release of keycode 37 is unconfirmed. Do not replay the transaction:",
			),
	);
});

test("partial stop survives root closure", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	const error = { code: "foreground_required", message: "Refusing XTEST delivery" };
	fake.actResult = { outcome: "unknown", performed: { delivery: "hid" }, error, evidence: { deliveredUnits: 2 } };
	let closed = false;
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const result = await act([press, press], { expect: { text: "Done", timeoutMs: 250 } });
	const { execution } = result.details;
	assert.equal(result.details.status, "target_closed");
	assert.equal(execution.outcome, "unknown", "the partial stop is not rewritten as didnt");
	assert.deepEqual(execution.error, error, "the original refusal is kept");
	assert.equal(execution.verification.status, "failed", "the check is still recorded");
	assert.ok(
		fake.text(result).startsWith("Stopped at action 1 (foreground_required). 2 input events posted.\nIts source root"),
	);
});

test("an unknown step makes the transaction unknown, and all-worked steps make it worked", async ({
	onTestFinished,
}) => {
	const { fake, act } = await observed(onTestFinished);
	const results = [
		{ outcome: "worked", performed: { delivery: "pid" } },
		{ outcome: "unknown", performed: { delivery: "pid" } },
	];
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		return results.shift() ?? { outcome: "worked", performed: { delivery: "pid" } };
	};
	const mixed = await act([press, press]);
	assert.equal(mixed.details.execution.outcome, "unknown");
	assert.deepEqual(
		mixed.details.execution.steps.map((step) => step.outcome),
		["worked", "unknown"],
	);
	const { stateId } = await fake.observe();
	const clean = await fake.call(fake.bridge.executeAct, { stateId, actions: [press, press] });
	assert.equal(clean.details.execution.outcome, "worked");
	assert.equal(clean.details.execution.actionCount, 2);
});

test("an observed setText value turns an unknown helper outcome into worked", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	fake.actResult = { outcome: "unknown", performed: { delivery: "pid" } };
	fake.tree = [wireButton("b1", "Go", { value: "typed" })];
	const result = await act([{ action: "setText", ref: "@e2", text: "typed" }]);
	assert.equal(result.details.execution.outcome, "worked");
});

test("a strict-headless batch reply without checked steps is unknown, never a bare error", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake } = await observed(onTestFinished);
	for (const reply of [undefined, { outcome: "worked" }, { outcome: "worked", steps: [] }]) {
		const { stateId } = await fake.observe();
		currentPlatformBackend.actBatch = async () => reply;
		const result = await fake.call(fake.bridge.executeAct, { stateId, actions: [press] });
		assert.equal(result.details.execution.outcome, "unknown");
		assert.equal(result.details.execution.error.message, "Native action transaction returned no checked steps.");
		assert.ok(
			fake
				.text(result)
				.startsWith("Stopped (reply_lost). More input may have been delivered. Do not replay the transaction:"),
		);
	}
});

test("a strict-headless batch widens its transport budget by the shared per-character text budget", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake, act } = await observed(onTestFinished);
	const budgets = [];
	currentPlatformBackend.actBatch = async (requests, options) => {
		budgets.push(options.timeoutMs);
		fake.actBatchCalls.push(requests);
		return fake.actBatchResult;
	};
	await act([press, { action: "setText", ref: "@e2", text: "x".repeat(10_000) }]);
	assert.equal(fake.actBatchCalls.length, 1);
	assert.deepEqual(budgets, [10_000 * fake.bridge.testing.TEXT_MS_PER_CHARACTER + 6_000]);
});

test("a strict-headless batch aggregates its checked steps and the batch root delta", async ({ onTestFinished }) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake, act } = await observed(onTestFinished);
	fake.actBatchResult = {
		outcome: "didnt",
		performed: { delivery: "ax", transaction: true, actionCount: 2 },
		stoppedAt: 1,
		steps: [
			{ outcome: "worked", performed: { delivery: "ax" } },
			{ outcome: "didnt", performed: { delivery: "ax" } },
		],
	};
	const result = await act([press, press, press]);
	assert.equal(fake.actBatchCalls[0].length, 3);
	assert.equal(result.details.execution.outcome, "didnt");
	assert.equal(result.details.execution.stoppedAt, 1);
	assert.equal(result.details.execution.actionCount, 2);
});

test.for([false, true])(
	"a native batch reports a keyboard stop without inventing an action index (batch error: %s)",
	async (batchError, { onTestFinished }) => {
		vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
		const { fake, act } = await observed(onTestFinished);
		const error = { code: "app_blocked", message: "Blocked by the native helper" };
		fake.actBatchResult = {
			outcome: "didnt",
			error: batchError ? error : undefined,
			steps: [{ outcome: "worked" }, { outcome: "didnt", error: batchError ? undefined : error }],
		};
		const result = await act([press, press, press]);
		assert.equal(fake.actBatchCalls.length, 1);
		assert.equal(result.details.execution.stoppedAt, undefined);
		assert.deepEqual(result.details.execution.error, error);
		assert.ok(fake.text(result).startsWith("Stopped (app_blocked). Do not replay the transaction:"));
	},
);

test("a batch result without an outcome is treated as unknown, with or without a postcondition or a capture failure", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake } = await observed(onTestFinished);
	fake.actBatchResult = {
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	/** Observe, then run one press with extra `act_ui` params; returns the result. */
	const run = async (extra = {}) => {
		const { stateId } = await fake.observe();
		return await fake.call(fake.bridge.executeAct, { stateId, actions: [press], ...extra });
	};
	assert.equal((await run()).details.execution.outcome, "unknown");
	const preexisting = await run({ expect: { text: "Go", timeoutMs: 250 } });
	assert.equal(preexisting.details.execution.verification.status, "preexisting");
	assert.equal(
		preexisting.details.execution.outcome,
		"unknown",
		"a preexisting condition does not upgrade an unknown outcome",
	);
	const { stateId } = await fake.observe();
	let closed = false;
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const terminal = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [press],
		expect: { text: "Go", until: "absent", timeoutMs: 250 },
	});
	assert.equal(terminal.details.execution.verification.status, "verified");
	assert.equal(terminal.details.execution.outcome, "worked");
});

test("a native batch that reports a timed-out step without stopping skips the postcondition and stays unknown", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake, act } = await observed(onTestFinished);
	fake.actBatchResult = {
		outcome: "unknown",
		performed: { delivery: "ax", transaction: true, actionCount: 2 },
		steps: [
			{ outcome: "unknown", performed: { delivery: "ax" }, error: { code: "timeout", message: "step timed out" } },
			{ outcome: "worked", performed: { delivery: "ax" } },
		],
	};
	const result = await act([press, press], { expect: { text: "Done", timeoutMs: 250 } });
	const { execution } = result.details;
	assert.equal(execution.stoppedAt, undefined, "the helper reported no stop");
	assert.equal(execution.error, undefined, "the helper reported no batch error");
	assert.equal(fake.waits.length, 0, "no postcondition settles an indeterminate step");
	assert.equal(execution.verification, undefined);
	assert.equal(execution.outcome, "unknown", "observed values cannot prove the timed-out delivery");
	assert.ok(fake.text(result).startsWith("Action 1 timed out; whether it was delivered is unknown."));
});

test("a failing wait on a batch without an outcome still reaches the terminal result for a closed root", async ({
	onTestFinished,
}) => {
	vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
	const { fake, act } = await observed(onTestFinished);
	fake.actBatchResult = {
		performed: { delivery: "ax", transaction: true, actionCount: 1 },
		steps: [{ outcome: "worked", performed: { delivery: "ax" } }],
	};
	let closed = false;
	fake.waitFor = async () => {
		closed = true;
		throw new Error("wait failed");
	};
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const result = await act([press], { expect: { text: "Go", timeoutMs: 250 } });
	assert.equal(result.details.status, "target_closed");
	assert.equal(result.details.execution.verification.status, "failed");
	assert.equal(result.details.execution.outcome, "didnt");
});

test("expect distinguishes a verified change from a preexisting condition and sends the scope and mode", async ({
	onTestFinished,
}) => {
	const { fake, act } = await observed(onTestFinished);
	const verified = await act([press], { expect: { text: "Done", timeoutMs: 400 } });
	assert.equal(verified.details.execution.verification.status, "verified");
	assert.equal(verified.details.execution.outcome, "worked");
	assert.deepEqual(
		{
			text: fake.waits[0].request.text,
			gone: fake.waits[0].request.gone,
			scopeRef: fake.waits[0].request.scopeRef,
			timeoutMs: fake.waits[0].request.timeoutMs,
		},
		{ text: "Done", gone: false, scopeRef: undefined, timeoutMs: 400 },
	);
	assert.equal(fake.waits[0].options.timeoutMs, 2_400);

	const { stateId } = await fake.observe();
	const preexisting = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [press],
		expect: { text: "Go", scopeRef: "@e1" },
	});
	assert.equal(preexisting.details.execution.verification.status, "preexisting");
	assert.equal(fake.waits[1].request.scopeRef, "w", "the scope ref goes out as the wire ref");

	const { stateId: next } = await fake.observe();
	// The successor observation must corroborate the helper's absence.
	fake.waitFor = async () => {
		fake.tree = [];
		return { found: true, gone: true, nodeCount: 1 };
	};
	const gone = await fake.call(fake.bridge.executeAct, {
		stateId: next,
		actions: [press],
		expect: { text: "Go", until: "absent" },
	});
	assert.equal(gone.details.execution.verification.status, "verified");
	assert.equal(gone.details.execution.verification.gone, true);
});

test("an unmet expect marks the transaction didnt with a postcondition error", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	fake.waitFor = async () => ({ found: false, timedOut: true });
	const result = await act([press], { expect: { text: "Never", timeoutMs: 250 } });
	assert.equal(result.details.execution.verification.status, "failed");
	assert.equal(result.details.execution.outcome, "didnt");
	assert.deepEqual(result.details.execution.error, {
		code: "postcondition_failed",
		message: "The action was delivered but its postcondition was not satisfied within 250ms.",
	});
});

test("expect with an unknown scope or no matcher is refused before the helper acts", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	await assert.rejects(
		() => act([press], { expect: { text: "x", scopeRef: "@e99" } }),
		/Condition scope ref '@e99' is unavailable in this state\./,
	);
	await assert.rejects(() => act([press], { expect: {} }), /A UI condition requires text, role, or value\./);
	assert.deepEqual(fake.actCalls, []);
});

/**
 * Make the post-act observation fail, as when the window closes under the action.
 * @param {object} fake Fake desktop controls.
 * @param {() => void} [before] Runs when the capture is attempted.
 * @param {unknown} [failure] What the capture throws.
 * @returns {void}
 * @throws {never} Installs the hook only.
 */
function failCapture(fake, before = () => {}, failure = new Error("capture failed")) {
	fake.lookPayload = () => {
		before();
		throw failure;
	};
}

test("a failed successor capture with the window still listed is a terminal observation failure", async ({
	onTestFinished,
}) => {
	const { fake, stateId, act } = await observed(onTestFinished);
	failCapture(fake);
	const result = await act([press]);
	assert.equal(result.details.status, "post_action_observation_failed");
	assert.equal(result.details.baseStateId, stateId);
	assert.deepEqual(result.details.error, { code: "post_action_observation_failed", message: "capture failed" });
	assert.equal(result.details.cause, undefined);
	assert.match(
		fake.text(result),
		/^The action was delivered, but its source root App1 \u2014 Main could not be observed afterward: capture failed\nNo successor state was created\./,
	);
	await assert.rejects(() => act([press]), /State is stale for desktop-pid:1/, "the consumed state is not reused");
});

test("a non-Error failure is stringified into the terminal result", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	failCapture(fake, () => {}, "plain failure");
	const result = await act([press]);
	assert.equal(result.details.error.message, "plain failure");
});

test("a root_not_found failure while the root is listed reports an expired root ref", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	failCapture(fake, () => {}, Object.assign(new Error("gone ref"), { code: "root_not_found" }));
	const result = await act([press]);
	assert.equal(result.details.error.code, "root_stale");
	assert.equal(
		result.details.error.message,
		"Root expired or was never valid for observation (gone ref). Rediscover with find_roots.",
	);
	assert.equal(result.details.status, "post_action_observation_failed");
});

test("a root_not_found failure proves nothing when the identity probe itself fails", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	let probing = false;
	failCapture(
		fake,
		() => {
			probing = true;
		},
		Object.assign(new Error("gone ref"), { code: "root_not_found" }),
	);
	fake.listRootsHook = (query) => {
		if (probing) throw new Error("listing failed");
		return query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	};
	const result = await act([press]);
	assert.equal(result.details.error.code, "post_action_observation_failed");
	assert.equal(result.details.status, "post_action_observation_failed");
	assert.equal(result.details.cause, undefined, "a failed probe cannot prove the root closed");
});

test("a root that closed under the action is reported with a synthetic closed delta", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	let closed = false;
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const result = await act([press]);
	assert.equal(result.details.status, "target_closed");
	assert.equal(result.details.cause, "closed");
	assert.deepEqual(result.details.successors, []);
	assert.equal(result.details.error.code, "target_closed");
	assert.deepEqual(result.details.execution.rootDelta, [
		{
			change: "closed",
			kind: "window",
			ref: "@r1",
			title: "Main",
			pid: 1,
			metadata: { source: "post_action_identity_probe" },
		},
	]);
	assert.match(
		fake.text(result),
		/^The action was delivered, and its source root App1 \u2014 Main closed before a successor observation could be captured\./,
	);
});

test("a helper closed delta for the target is not duplicated by the identity probe", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	let closed = false;
	fake.actResult = {
		outcome: "worked",
		performed: { delivery: "pid" },
		rootDelta: [{ change: "closed", kind: "window", ref: "ax:w1", pid: 1 }],
	};
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const result = await act([press]);
	assert.equal(result.details.status, "target_closed");
	assert.equal(result.details.execution.rootDelta.length, 1, "no synthetic duplicate");
	assert.equal(result.details.execution.rootDelta[0].ref, "@r1", "the native ref was rewritten to the public ref");
});

test("a closed root with a replacement dialog names its successor, and a failed expect is carried through", async ({
	onTestFinished,
}) => {
	const dialog = desktopRoot({
		pid: 1,
		windowId: 150,
		rootRef: "ax:dlg",
		windowRef: "ax:dlg",
		kind: "dialog",
		title: "Replace",
		isModal: true,
		isFocused: true,
	});
	const bare = desktopRoot({ pid: 1, windowId: 151, rootRef: "ax:bare", windowRef: "ax:bare", title: "" });
	const menu = desktopRoot({
		pid: 1,
		windowId: 152,
		rootRef: "ax:menu",
		windowRef: "ax:menu",
		kind: "menu",
		title: "Menu",
	});
	// Live roots that cannot or need not match by `rootRef`: another app, one with only a `windowRef`, one with no native ref at all.
	const stranger = desktopRoot({ pid: 3, windowId: 300, rootRef: "ax:stranger", windowRef: "ax:stranger" });
	const nameless = {
		...desktopRoot({ pid: 1, windowId: 153, title: "Nameless" }),
		rootRef: undefined,
		windowRef: undefined,
	};
	const windowOnly = {
		...desktopRoot({ pid: 1, windowId: 154, windowRef: "ax:wonly", title: "WindowOnly" }),
		rootRef: undefined,
	};
	const { fake, act } = await observed(onTestFinished, {
		roots: [desktopRoot({ pid: 1 }), dialog, bare, menu, windowOnly, stranger],
	});
	let closed = false;
	fake.actResult = {
		outcome: "worked",
		performed: { delivery: "pid" },
		rootDelta: [
			{ change: "appeared", kind: "dialog", ref: "ax:dlg", title: "Replace", pid: 1, isModal: true },
			{ change: "appeared", kind: "window", ref: "ax:bare", pid: 1 },
			{ change: "appeared", kind: "menu", ref: "ax:menu", title: "Menu", pid: 1 },
			{ change: "focused", kind: "dialog", ref: "ax:dlg", pid: 1 },
			{ change: "appeared", kind: "dialog", pid: 1 },
			{ change: "appeared", kind: "dialog", ref: "ax:elsewhere", pid: 2 },
			{ change: "appeared", kind: "window", ref: "ax:wonly", pid: 1 },
			{ change: "appeared", kind: "window", ref: "ax:stranger", pid: 3 },
		],
	};
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) => {
		if (closed) return [stranger, nameless, windowOnly, dialog, bare, menu];
		return query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	};
	const result = await act([press], { expect: { text: "Done", timeoutMs: 250 } });
	assert.equal(result.details.cause, "replaced");
	assert.deepEqual(
		result.details.successors.map(({ kind, title, isModal }) => ({ kind, title, isModal })),
		[
			{ kind: "dialog", title: "Replace", isModal: true },
			{ kind: "window", title: undefined, isModal: undefined },
			{ kind: "window", title: undefined, isModal: undefined },
		],
		"only appeared window, dialog and sheet roots that are still listed replace the target",
	);
	assert.ok(result.details.successors.every((successor) => /^@r\d+$/.test(successor.ref)));
	const [dialogRef, bareRef, windowRef] = result.details.successors.map((successor) => successor.ref);
	assert.ok(
		fake
			.text(result)
			.includes(
				`It was replaced by dialog "Replace" (modal) (${dialogRef}), window "" (${bareRef}), window "" (${windowRef}).`,
			),
		fake.text(result),
	);
	assert.match(fake.text(result), /call observe_ui on one of those refs to /i);
	assert.equal(
		result.details.execution.verification.status,
		"failed",
		"the target closed before a presence postcondition could be verified",
	);
	assert.equal(result.details.execution.outcome, "didnt");
	assert.equal(result.details.execution.error.code, "postcondition_failed");
});

test("a closed root satisfies an absence postcondition", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	let closed = false;
	failCapture(fake, () => {
		closed = true;
	});
	fake.listRootsHook = (query) =>
		closed ? [] : query?.pid ? fake.roots.filter((root) => root.pid === query.pid) : fake.roots;
	const result = await act([press], { expect: { text: "Go", until: "absent", timeoutMs: 250 } });
	assert.deepEqual(
		{
			status: result.details.execution.verification.status,
			gone: result.details.execution.verification.gone,
			outcome: result.details.execution.outcome,
			error: result.details.execution.error,
		},
		{ status: "verified", gone: true, outcome: "worked", error: undefined },
	);
});

test.for([
	{ count: 1, ran: "Action 1 ran." },
	{ count: 2, ran: "Actions 1-2 ran." },
])(
	"an abort during the failing capture says which actions ran and not to replay ($count)",
	async ({ count, ran }, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished);
		const abort = new AbortController();
		failCapture(fake, () => abort.abort(), new Error("capture aborted"));
		await assert.rejects(act(Array(count).fill(press), {}, abort.signal), (error) => {
			assert.equal(error.message, `${ran} The follow-up observation was aborted. ${AGAIN}`);
			assert.equal(error.code, "aborted");
			assert.equal(error.execution.actionCount, count);
			assert.equal(error.cause.message, "capture aborted");
			return true;
		});
	},
);

test("an abort during the settle after every action ran says so instead of a bare abort", async ({
	onTestFinished,
}) => {
	const { fake, act } = await observed(onTestFinished);
	const abort = new AbortController();
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		if (fake.actCalls.length === 2) setTimeout(() => abort.abort(), 0);
		return { outcome: "worked", performed: { delivery: "pid" } };
	};
	await assert.rejects(act([press, press], {}, abort.signal), {
		message: `Actions 1-2 ran. The follow-up observation was aborted. ${AGAIN}`,
	});
});

test("helper root-delta refs become public refs, and unresolvable ones are dropped", async ({ onTestFinished }) => {
	const other = desktopRoot({ pid: 2, windowId: 250, rootRef: "ax:other", windowRef: "ax:other", title: "Other" });
	const { fake, act } = await observed(onTestFinished, {
		roots: [
			desktopRoot({ pid: 1 }),
			desktopRoot({ pid: 1, windowId: 120, rootRef: "ax:sheet", windowRef: "ax:sheet", kind: "sheet", title: "Sheet" }),
			other,
		],
	});
	fake.actResult = {
		outcome: "worked",
		performed: { delivery: "pid" },
		rootDelta: [
			{ change: "appeared", kind: "sheet", ref: "ax:sheet", pid: 1 },
			{ change: "appeared", kind: "window", ref: "ax:other", pid: 2 },
			{ change: "appeared", kind: "window", ref: "ax:unlisted", pid: 1 },
			{ change: "closed", kind: "window", ref: "ax:never-issued", pid: 1 },
			// Shaped like an extension ref, but from the helper: it names no listed root.
			{ change: "focused", kind: "window", ref: "@r9", pid: 1 },
			{ change: "focused", kind: "window", pid: 1 },
		],
	};
	const result = await act([press]);
	const refs = result.details.execution.rootDelta.map((delta) => delta.ref);
	assert.match(refs[0], /^@r\d+$/);
	assert.match(refs[1], /^@r\d+$/);
	assert.notEqual(refs[0], refs[1]);
	assert.deepEqual(refs.slice(2), [undefined, undefined, undefined, undefined]);
	const found = await fake.call(fake.bridge.executeFind, {});
	const byRef = Object.fromEntries(found.details.windows.map((window) => [window.windowRef, window]));
	assert.equal(byRef[refs[0]].app, "App1", "a root of the acted app keeps the target's app name");
	assert.equal(byRef[refs[1]].app, "App2", "a root of another app takes its own app name");
});

test("a listing failure while normalizing root deltas drops the refs it cannot resolve", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	fake.actResult = {
		outcome: "worked",
		performed: { delivery: "pid" },
		rootDelta: [{ change: "appeared", kind: "sheet", ref: "ax:sheet", pid: 1 }],
	};
	let acted = false;
	const delegate = currentPlatformBackend.act;
	currentPlatformBackend.act = async (request) => {
		acted = true;
		return await delegate(request);
	};
	fake.listRootsHook = (query) => {
		if (acted && query?.pid === 1 && !fake.listFailed) {
			fake.listFailed = true;
			throw new Error("listing failed");
		}
		return undefined;
	};
	const result = await act([press]);
	assert.equal(result.details.execution.rootDelta[0].ref, undefined);
});

test("a foreground modal that opened in front of the acted root is noted in the result", async ({ onTestFinished }) => {
	const modal = desktopRoot({
		pid: 1,
		windowId: 160,
		rootRef: "ax:modal",
		windowRef: "ax:modal",
		kind: "dialog",
		title: "Are you sure?",
		isModal: true,
		isFocused: true,
		zOrder: -1,
	});
	const { fake, act } = await observed(onTestFinished);
	const delegate = currentPlatformBackend.act;
	currentPlatformBackend.act = async (request) => {
		fake.roots = [...fake.roots, modal];
		return await delegate(request);
	};
	const result = await act([press]);
	assert.match(
		fake.text(result),
		/\nNote: dialog "Are you sure\?" is now a foreground modal in front of this root\. Call find_roots, then observe_ui it\.$/,
	);
});

test("the highest-scoring of several foreground modals is the one named", async ({ onTestFinished }) => {
	/** Build a focused modal dialog root of the acted app. */
	const modal = (windowId, title, over = {}) =>
		desktopRoot({
			pid: 1,
			windowId,
			rootRef: `ax:m${windowId}`,
			windowRef: `ax:m${windowId}`,
			kind: "dialog",
			title,
			isModal: true,
			isFocused: true,
			zOrder: -1,
			...over,
		});
	const { fake, act } = await observed(onTestFinished);
	const delegate = currentPlatformBackend.act;
	currentPlatformBackend.act = async (request) => {
		// The lower-scoring modal is listed first, so only the ranking puts the winner in front.
		fake.roots = [
			...fake.roots,
			modal(160, "Loser", { isMain: false }),
			modal(161, "Winner"),
			modal(162, "Offscreen", { isOnscreen: false }),
		];
		return await delegate(request);
	};
	const note = fake
		.text(await act([press]))
		.split("\n")
		.at(-1);
	assert.match(note, /^Note: dialog "Winner" is now a foreground modal/);
});

test("no modal note when the acted root is gone from the listing, is itself modal, or the listing fails", async ({
	onTestFinished,
}) => {
	const { fake } = await observed(onTestFinished);
	/** Run one press while `listing` answers the acted app's root listing; returns the result text. */
	const noteFor = async (listing) => {
		const { stateId } = await fake.observe();
		let acted = false;
		const delegate = currentPlatformBackend.act;
		currentPlatformBackend.act = async (request) => {
			acted = true;
			return await delegate(request);
		};
		const original = fake.listRootsHook;
		fake.listRootsHook = (query) => (acted && query?.pid === 1 ? listing(query) : original?.(query));
		try {
			return fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions: [press] }));
		} finally {
			currentPlatformBackend.act = delegate;
			fake.listRootsHook = original;
		}
	};
	const main = fake.roots[0];
	const modal = {
		...main,
		windowId: 160,
		rootRef: "ax:modal",
		windowRef: "ax:modal",
		title: "Sheet",
		isModal: true,
		isFocused: true,
		zOrder: -1,
	};
	assert.doesNotMatch(await noteFor(() => []), /foreground modal/, "target not listed");
	assert.doesNotMatch(
		await noteFor(() => [{ ...main, isModal: true }, modal]),
		/foreground modal/,
		"target itself modal",
	);
	assert.doesNotMatch(
		await noteFor(() => {
			throw new Error("listing failed");
		}),
		/foreground modal/,
		"listing failure is swallowed",
	);
	assert.doesNotMatch(await noteFor(() => [main]), /foreground modal/, "no competing modal");
	assert.match(
		await noteFor(() => [main, { ...modal, title: "" }]),
		/Note: dialog|Note: window "\(untitled\)"/,
		"an untitled modal is named",
	);
});

test("a tool called without params runs with defaults instead of failing on the state lookup", async ({
	onTestFinished,
}) => {
	const fake = await installFakeDesktop(onTestFinished);
	const found = await fake.call(fake.bridge.executeFind, undefined);
	assert.equal(found.details.tool, "find_roots");
	assert.equal(found.details.windows.length, 1);
});

test("an output ref skips the state lookup entirely", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	await assert.rejects(
		() => fake.call(fake.bridge.executeReadText, { ref: "@o99", stateId: "ignored" }),
		/Output ref '@o99' is unavailable or was evicted\./,
	);
});

test("a refusal after a delivered physical step keeps the transaction unknown and skips upgrades", async ({
	onTestFinished,
}) => {
	const { fake, act } = await observed(onTestFinished);
	const results = () => [
		{ outcome: "worked", performed: { delivery: "hid", mechanism: "xtest" } },
		{ outcome: "didnt", performed: { delivery: "ax" } },
	];
	let queue = results();
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		return queue.shift() ?? { outcome: "worked", performed: { delivery: "hid" } };
	};
	const result = await act([press, press, press], { expect: { text: "Done", timeoutMs: 250 } });
	const { execution } = result.details;
	assert.equal(fake.actCalls.length, 2, "nothing after the refusal is dispatched");
	assert.equal(execution.outcome, "unknown", "the delivered prefix is not relabeled didnt");
	assert.equal(execution.stoppedAt, 1);
	assert.equal(execution.actionCount, 2);
	assert.equal(fake.waits.length, 0, "no postcondition can upgrade a partial transaction");
	assert.equal(execution.verification, undefined);

	// Matching observed values cannot upgrade it either.
	queue = results();
	fake.tree = [wireButton("b1", "Go", { value: "typed" })];
	const { stateId } = await fake.observe();
	const typed = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [
			{ action: "setText", ref: "@e2", text: "typed" },
			{ action: "setText", ref: "@e2", text: "typed" },
		],
	});
	assert.equal(typed.details.execution.outcome, "unknown");
	assert.equal(typed.details.execution.stoppedAt, 1);
});

test("an errorless first-step didnt is a stop: a matching observed value never upgrades it", async ({
	onTestFinished,
}) => {
	const { fake } = await observed(onTestFinished);
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		return { outcome: "didnt", performed: { delivery: "ax" } };
	};
	fake.tree = [wireButton("b1", "Go", { value: "typed" })];
	const { stateId } = await fake.observe();
	const typed = await fake.call(fake.bridge.executeAct, {
		stateId,
		actions: [{ action: "setText", ref: "@e2", text: "typed" }],
	});
	assert.equal(typed.details.execution.stoppedAt, 0);
	assert.equal(typed.details.execution.outcome, "didnt", "the stop is kept, not promoted to worked");
});

for (const code of ["input_unsafe", "cancelled"]) {
	test(`a ${code} thrown after a delivered step keeps the checked prefix and stop index as unknown`, async ({
		onTestFinished,
	}) => {
		const { fake, act } = await observed(onTestFinished);
		let calls = 0;
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			calls += 1;
			if (calls === 1) return { outcome: "worked", performed: { delivery: "hid", mechanism: "xtest" } };
			throw Object.assign(new Error(`Refused: ${code}`), { code });
		};
		const result = await act([press, press, press]);
		const { execution } = result.details;
		assert.equal(fake.actCalls.length, 2, "nothing after the refusal is dispatched");
		assert.equal(execution.outcome, "unknown", "never success, never a bare error");
		assert.equal(execution.stoppedAt, 1);
		assert.equal(execution.actionCount, 2);
		assert.equal(execution.steps[0].outcome, "worked");
		assert.equal(execution.error.code, code);
	});
}

test("an input_unsafe thrown before any step ran still throws: nothing was delivered", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	currentPlatformBackend.act = async () => {
		throw Object.assign(new Error("Refusing physical input"), { code: "input_unsafe" });
	};
	await assert.rejects(act([press, press]), /Refusing physical input/);
	assert.equal(fake.actCalls.length, 0);
});

/** A `HelperCommandError`, `HelperTransportError` or plain `Error` with the fields a client gives it. */
const thrown = (message, fields = {}) => Object.assign(new Error(message), fields);

// Every way a later action can throw: what ran is named, whatever the error's code. A helper's answer proves a request
// was written, so no refusal says the action did not run: it may have moved focus or fallen back after a sent call.
test.for([
	{ exit: "a stale ref on Windows", code: "stale_ref", platform: "windows" },
	{ exit: "a focus refusal on Windows", code: "focus_not_acquired", platform: "windows" },
	{ exit: "a failed stdin write on Windows", code: "EPIPE", platform: "windows" },
	{ exit: "a stale look on macOS", code: "stale_look", platform: "macos" },
	{ exit: "a daemon gone before the send", code: "helper_not_listening", platform: "macos" },
	{ exit: "a refusal on Linux", code: "coordinate_unavailable_for_root", platform: "linux" },
])("$exit at action 2 names action 1", async ({ code, platform }, { onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished, platform === "macos" ? { platform } : windowsDesktop(platform));
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		if (fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "pid" } };
		throw thrown(`refused: ${code}`, { code });
	};
	const result = await act([press, press, press]);
	const { execution } = result.details;
	assert.equal(fake.actCalls.length, 2);
	assert.equal(execution.outcome, "unknown");
	assert.equal(execution.stoppedAt, 1);
	assert.deepEqual(execution.error, { code, message: `refused: ${code}` });
	assert.equal(execution.steps[1].outcome, "didnt");
	const text = fake.text(result);
	// A code that is not a plain identifier, like an errno, is rendered `unknown`.
	const rendered = code === "EPIPE" ? "unknown" : code;
	assert.ok(
		text.startsWith(`Stopped at action 2 (${rendered}); whether the transaction was delivered is unknown.${RAN}`),
		text,
	);
	assert.doesNotMatch(text, /did not run/);
	assert.match(text, / Do not replay the transaction:/);
});

// A batch's stop index is the helper's own, so a refusal can stop at action 1 with no thrown error.
test.for([
	{ platform: "windows", code: "stale_ref", safe: true },
	{ platform: "macos", code: "stale_look", safe: true },
	{ platform: "linux", code: "foreground_required", safe: false },
	{ platform: "macos", code: "internal_error", safe: false },
])(
	"a strict-headless $platform batch refused at action 1 with $code says whether a retry is safe",
	async ({ platform, code, safe }, { onTestFinished }) => {
		vi.stubEnv("PI_COMPUTER_USE_HEADLESS", "1");
		const { fake, act } = await observed(
			onTestFinished,
			platform === "macos" ? { platform } : windowsDesktop(platform),
		);
		const step = { outcome: "didnt", error: { code, message: "refused" } };
		currentPlatformBackend.actBatch = async () => ({ ...step, stoppedAt: 0, steps: [step] });
		const text = fake.text(await act([press, press]));
		assert.equal(text.includes("nothing was posted, so a retry is safe"), safe, text);
		assert.equal(text.includes("Do not replay the transaction"), !safe, text);
	},
);

test.for(["Cannot call write after a stream was destroyed", "Something\nbroke"])(
	"an uncoded failure at action 2 is unknown delivery: %s",
	async (message, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished);
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			if (fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "pid" } };
			throw new Error(message);
		};
		const result = await act([press, press, press]);
		const { execution } = result.details;
		assert.equal(fake.actCalls.length, 2);
		assert.equal(execution.outcome, "unknown");
		assert.equal(execution.steps[1].outcome, "unknown");
		assert.deepEqual(execution.evidence, { deliveryUncertain: true });
		const text = fake.text(result);
		assert.ok(
			text.startsWith(
				`Stopped at action 2 (action_failed). More input may have been delivered.${RAN} Cause: "${message.replace("\n", "\\n")}". Do not replay the transaction:`,
			),
			text,
		);
	},
);

test("a non-Error thrown at action 2 is reported like any uncoded failure", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		if (fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "pid" } };
		throw "gone";
	};
	const result = await act([press, press]);
	assert.deepEqual(result.details.execution.error, { code: "action_failed", message: "gone" });
});

test("an abort before the next send says that action did not run", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	const abort = new AbortController();
	currentPlatformBackend.act = async (request) => {
		if (abort.signal.aborted) throw new Error("Operation aborted.");
		fake.actCalls.push(request);
		abort.abort();
		return { outcome: "worked", performed: { delivery: "pid" } };
	};
	await assert.rejects(act([press, press, press], {}, abort.signal), (error) => {
		assert.equal(
			error.message,
			`Stopped at action 2 (aborted); whether the transaction was delivered is unknown.${RAN} Action 2 did not run. The follow-up observation was aborted. ${AGAIN}`,
		);
		assert.equal(error.code, "aborted");
		assert.equal(error.execution.steps[1].outcome, "didnt");
		return true;
	});
	assert.equal(fake.actCalls.length, 1);
});

// The foreground retry follows a background request that was written and answered, so an abort before the retry is sent
// cannot mean the action did not run: it is an unknown delivery, at the first action too.
const refusedInBackground = () => {
	throw thrown("Needs the foreground", { code: "foreground_required" });
};
const postedNothing = () => ({ outcome: "didnt", evidence: { postedUnits: 0 } });
const keypress = { action: "keypress", ref: "@e2", keys: ["Enter"] };
test.for([
	{ answer: "foreground_required", platform: "linux", action: press, background: refusedInBackground, at: 1 },
	{ answer: "foreground_required", platform: "macos", action: press, background: refusedInBackground, at: 0 },
	{ answer: "a didnt that posted nothing", platform: "macos", action: keypress, background: postedNothing, at: 1 },
])(
	"an abort waiting to retry $answer on $platform at index $at is unknown delivery",
	async ({ platform, action, background, at }, { onTestFinished }) => {
		const { fake, act } = await observed(
			onTestFinished,
			platform === "macos" ? { platform } : windowsDesktop(platform),
		);
		const { withDesktopLock } = await import("../src/desktop.ts");
		const abort = new AbortController();
		const gate = Promise.withResolvers();
		let holder;
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			if (fake.actCalls.length <= at) return { outcome: "worked", performed: { delivery: "pid" } };
			// Another desktop tool takes the lock, so the foreground retry has to wait for it.
			holder = withDesktopLock(() => gate.promise);
			setTimeout(() => {
				abort.abort();
				gate.resolve();
			}, 0);
			return background();
		};
		await assert.rejects(act([press, action].slice(1 - at), {}, abort.signal), (error) => {
			assert.equal(error.execution.outcome, "unknown");
			assert.equal(error.execution.steps[at].outcome, "unknown");
			assert.equal(error.execution.error.code, "action_failed");
			assert.ok(
				error.message.startsWith(
					`Stopped at action ${at + 1} (action_failed). More input may have been delivered.${at ? RAN : ""} Cause: "Operation aborted.".`,
				),
				error.message,
			);
			assert.doesNotMatch(error.message, /did not run|retry is safe/);
			return true;
		});
		await holder;
		assert.equal(fake.actCalls.length, at + 1, "the foreground retry is never sent");
	},
);

test.for([
	{ at: 0, ran: "" },
	{ at: 1, ran: RAN },
])(
	"a reply without an outcome at action $at is a lost reply, never a bare error",
	async ({ at, ran }, { onTestFinished }) => {
		const { fake, act } = await observed(onTestFinished);
		currentPlatformBackend.act = async (request) => {
			fake.actCalls.push(request);
			return fake.actCalls.length > at ? { performed: {} } : { outcome: "worked", performed: { delivery: "pid" } };
		};
		const result = await act([press, press, press]);
		assert.equal(fake.actCalls.length, at + 1);
		assert.equal(result.details.execution.error.message, "Helper act returned an invalid result without an outcome.");
		assert.ok(
			fake
				.text(result)
				.startsWith(
					`Stopped at action ${at + 1} (reply_lost). More input may have been delivered.${ran} Do not replay the transaction:`,
				),
		);
	},
);

// macOS posts pointer input before these: they report a failure, not a refusal.
test.for([
	{ code: "input_failed", message: "Failed to create mouse drag event", at: 0 },
	{ code: "input_failed", message: "Failed to create mouse drag event", at: 1 },
	{ code: "internal_error", message: "The operation was cancelled.", at: 1 },
])("a $code at index $at is unknown delivery, never a refusal", async ({ code, message, at }, { onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished, { platform: "macos" });
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		if (fake.actCalls.length <= at) return { outcome: "worked", performed: { delivery: "pid" } };
		throw thrown(message, { code });
	};
	const result = await act([press, press, press]);
	const { execution } = result.details;
	assert.equal(fake.actCalls.length, at + 1);
	assert.equal(execution.outcome, "unknown");
	assert.equal(execution.steps[at].outcome, "unknown");
	assert.deepEqual(execution.error, { code, message });
	assert.deepEqual(execution.evidence, { deliveryUncertain: true });
	assert.ok(
		fake
			.text(result)
			.startsWith(
				`Stopped at action ${at + 1} (${code}). More input may have been delivered.${at ? RAN : ""} Cause: "${message}". Do not replay the transaction:`,
			),
		fake.text(result),
	);
});

test("an abort on a non-Error rejection still records a message", async ({ onTestFinished }) => {
	const { fake, act } = await observed(onTestFinished);
	const abort = new AbortController();
	currentPlatformBackend.act = async (request) => {
		fake.actCalls.push(request);
		if (fake.actCalls.length === 1) return { outcome: "worked", performed: { delivery: "pid" } };
		abort.abort();
		throw "cancelled by the host";
	};
	await assert.rejects(act([press, press], {}, abort.signal), (error) => {
		assert.deepEqual(error.execution.error, { code: "aborted", message: "cancelled by the host" });
		return true;
	});
});
