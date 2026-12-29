// Whole-desktop tools: input validation and helper wire mapping (no real input is posted).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

test("desktop tool validation, locking and off-macOS refusal", async () => {
	// Static native wiring checks supplement mocked calls below. They do not prove live GUI behavior.
	const swift = readFileSync(new URL("../native/macos/src/bridge.swift", import.meta.url), "utf8");
	assert.match(
		swift,
		/case "captureDisplay":\s+return try captureDisplay\(request\)/,
		"native display capture dispatch must remain",
	);
	assert.match(
		swift,
		/case "desktopInput":\s+return try desktopInput\(request\)/,
		"native desktop input dispatch must remain",
	);
	assert.match(
		swift,
		/let cursor = CGEvent\(source: nil\)\?\.location/,
		"cursor readback must use top-left global coordinates",
	);
	assert.match(swift, /for step in interpolatedDragPoints\(/, "native drags must interpolate");
	assert.match(
		swift,
		/let tiers:[^\n]+bundleIdentifier[^\n]+localizedName[^\n]+executableURL/,
		"activation must rank bundle id before name before executable",
	);
	assert.match(swift, /code: "ambiguous_app"/, "ambiguous activation must fail closed");
	assert.match(
		swift,
		/executableURL = URL\(fileURLWithPath: "\/usr\/bin\/open"\)/,
		"activation must use killable open subprocess",
	);
	assert.match(swift, /NSPasteboard\.general\.string\(forType: \.string\)/, "native clipboard read must remain");
	assert.match(
		swift,
		/NSPasteboard\.general\.setString\(text, forType: \.string\)/,
		"native clipboard write must remain",
	);

	const { executeDesktopInput, validateDesktopInput } = await import("../src/desktop.ts");

	for (const bad of [
		{ action: "click", x: Number.NaN, y: 1 },
		{ action: "click", x: 1, y: 1, clickCount: 4 },
		{ action: "scroll", x: 1, y: 1 },
		{ action: "drag", path: [{ x: 1, y: 1 }] },
		{ action: "typeText", text: "" },
		{ action: "keypress", keys: [] },
		{ action: "activateApp" },
		{ action: "activateApp", app: "  " },
		{ action: "writeClipboard", text: "" },
		{ action: "writeClipboard" },
		{ action: "bogus" },
	])
		assert.throws(() => validateDesktopInput(bad), undefined, JSON.stringify(bad));
	for (const good of [
		{ action: "moveMouse", x: -500, y: 20 },
		{ action: "click", x: 1, y: 2, button: "right", clickCount: 2 },
		{ action: "scroll", x: 1, y: 1, scrollY: -3 },
		{
			action: "drag",
			path: [
				{ x: 0, y: 0 },
				{ x: 5, y: 5 },
			],
		},
		{ action: "typeText", text: "hi" },
		{ action: "keypress", keys: ["cmd+space"] },
		{ action: "activateApp", app: "com.apple.TextEdit" },
		{ action: "readClipboard" },
		{ action: "writeClipboard", text: "x" },
	])
		assert.doesNotThrow(() => validateDesktopInput(good));
	assert.throws(
		() => validateDesktopInput({ action: "scroll", x: 1, y: 1, scrollY: 0.4 }),
		/non-zero scrollX or scrollY delta/,
	);

	if (process.platform !== "darwin") {
		// Execution is darwin-only by design; the wire mapping and gating test below is skipped here.
		await assert.rejects(executeDesktopInput("x", { action: "click", x: 1, y: 1 }), /only implemented on macOS/);
	}

	// Calls are serialized across a cooperative microtask yield, not an assumed delay.
	const { withDesktopLock } = await import("../src/desktop.ts");
	const order = [];
	await Promise.all([
		withDesktopLock(
			/** @returns {Promise<void>} Records a cooperative lock-held transaction. @throws {never} No intentional failures. */
			async () => {
				order.push("a1");
				await Promise.resolve();
				order.push("a2");
			},
		),
		withDesktopLock(async () => {
			order.push("b1");
			order.push("b2");
		}),
	]);
	assert.deepEqual(order, ["a1", "a2", "b1", "b2"]);

	// An aborted, still-queued call never runs.
	const controller = new AbortController();
	const ran = [];
	const slow = withDesktopLock(
		/** @returns {Promise<void>} Yields once while retaining desktop ownership. @throws {never} No intentional failures. */
		async () => {
			await Promise.resolve();
			ran.push("slow");
		},
	);
	const queued = withDesktopLock(async () => {
		ran.push("queued");
	}, controller.signal);
	controller.abort();
	await slow;
	await assert.rejects(queued, /aborted/);
	assert.deepEqual(ran, ["slow"]);
});

test.skipIf(process.platform !== "darwin")("desktop helper wire mapping and gating", async ({ onTestFinished }) => {
	const { macosHelper } = await import("../src/platform/macos/helper.ts");
	const command = macosHelper.command;
	onTestFinished(() => {
		macosHelper.command = command;
	});
	const { executeDesktopInput, executeDesktopScreenshot } = await import("../src/desktop.ts");
	const sent = [];
	/**
	 * Record desktop-input wire calls.
	 * @param {string} name Wire command.
	 * @param {object} args Action arguments.
	 * @returns {Promise<object>} Mock delivery result.
	 * @throws {TypeError} If action arguments are absent.
	 */
	macosHelper.command = async (name, args) => {
		assert.equal(name, "captureDisplay");
		assert.deepEqual(
			{ ...args, blockedBundleIds: undefined },
			{ display: 1, maxDimension: 1200, blockedBundleIds: undefined },
		);
		assert.ok(args.blockedBundleIds.includes("com.apple.SecurityAgent"), "capture carries the blocklist");
		return {
			display: 1,
			displays: [{ index: 1, isMain: false, frame: { x: 341, y: -1080, w: 1920, h: 1080 } }],
			frame: { x: 341, y: -1080, w: 1920, h: 1080 },
			image: { jpegBase64: "fixture", width: 1200, height: 675 },
		};
	};
	const screenshot = await executeDesktopScreenshot("s", { display: 1, maxDimension: 1200 });
	assert.match(screenshot.content[0].text, /global frame 341,-1080 1920x1080/);
	assert.match(screenshot.content[0].text, /image pixel \/ 0\.625/);
	assert.deepEqual(screenshot.content[1], { type: "image", data: "fixture", mimeType: "image/jpeg" });
	assert.equal(screenshot.details.scale, 0.625);
	macosHelper.command = async (name, args) => {
		sent.push({ name, args });
		return { performed: args.action, mouse: { x: 0, y: 0 } };
	};
	await executeDesktopInput("1", { action: "typeText", text: "x" });
	await executeDesktopInput("2", { action: "keypress", keys: ["return"] });
	await executeDesktopInput("3", { action: "click", x: 3, y: 4 });
	assert.deepEqual(
		sent.map((c) => [c.name, c.args.action]),
		[
			["desktopInput", "type"],
			["desktopInput", "key"],
			["desktopInput", "click"],
		],
	);
	await assert.rejects(executeDesktopInput("4", { action: "click", x: Number.NaN, y: 0 }));
	assert.equal(sent.length, 3, "invalid input must not reach the helper");

	/**
	 * Model activation and clipboard results for wire/rendering assertions.
	 * @param {string} name Wire command.
	 * @param {object} args Action arguments.
	 * @returns {Promise<object>} Mock action result.
	 * @throws {TypeError} If required action fields are missing.
	 */
	macosHelper.command = async (name, args) => {
		sent.push({ name, args });
		if (args.action === "activateApp")
			return {
				performed: "activateApp",
				pid: 42,
				appName: "TextEdit",
				frontmost: true,
			};
		if (args.action === "readClipboard")
			return {
				performed: "readClipboard",
				text: "clip",
				truncated: true,
				length: 100_001,
			};
		return { performed: args.action, length: args.text.length };
	};
	const activated = await executeDesktopInput("a", {
		action: "activateApp",
		app: "TextEdit",
	});
	assert.equal(sent.at(-1).args.action, "activateApp");
	assert.equal(sent.at(-1).args.app, "TextEdit");
	assert.ok(
		sent.at(-1).args.blockedBundleIds.includes("com.apple.SecurityAgent"),
		"desktop_input carries the blocklist",
	);
	assert.match(activated.content[0].text, /TextEdit \(pid 42\) is now the frontmost app/);
	assert.equal(activated.details.pid, 42);
	const read = await executeDesktopInput("r", { action: "readClipboard" });
	assert.match(read.content[0].text, /100001 chars, truncated/);
	assert.match(
		read.content[0].text,
		/<clipboard>\nclip\n<\/clipboard>$/,
		"clipboard content must be fenced as untrusted data",
	);
	assert.equal(read.details.truncated, true);
	assert.match(
		(await executeDesktopInput("w", { action: "writeClipboard", text: "abc" })).content[0].text,
		/Clipboard set \(3 chars\)/,
	);
	/**
	 * Model an unavailable application.
	 * @returns {Promise<never>} Always rejects.
	 * @throws {Error} Reports app_not_found.
	 */
	macosHelper.command = async () => {
		throw Object.assign(new Error("No running or installed app named 'Nope'"), {
			code: "app_not_found",
		});
	};
	await assert.rejects(executeDesktopInput("n", { action: "activateApp", app: "Nope" }), /Nope/);
	/**
	 * Restore successful wire recording before permission-gating checks.
	 * @param {string} name Wire command.
	 * @param {object} args Action arguments.
	 * @returns {Promise<object>} Mock delivery result.
	 * @throws {TypeError} If action arguments are absent.
	 */
	macosHelper.command = async (name, args) => {
		sent.push({ name, args });
		return { performed: args.action, mouse: { x: 0, y: 0 } };
	};
	// Gating: disabled and headless both refuse before any helper call.
	const { loadComputerUseConfig } = await import("../src/config.ts");
	const before = sent.length;
	process.env.PI_COMPUTER_USE_DESKTOP_CONTROL = "0";
	loadComputerUseConfig(process.cwd());
	await assert.rejects(executeDesktopInput("5", { action: "click", x: 1, y: 1 }), /disabled/);
	delete process.env.PI_COMPUTER_USE_DESKTOP_CONTROL;
	process.env.PI_COMPUTER_USE_HEADLESS = "1";
	loadComputerUseConfig(process.cwd());
	await assert.rejects(executeDesktopInput("6", { action: "click", x: 1, y: 1 }), /headless/);
	delete process.env.PI_COMPUTER_USE_HEADLESS;
	loadComputerUseConfig(process.cwd());
	assert.equal(sent.length, before, "gated calls must not reach the helper");
});
