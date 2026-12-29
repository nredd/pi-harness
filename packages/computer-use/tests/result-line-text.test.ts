// App, page and helper text stays on its own result line (nredd/pi-harness#2080, #2070).
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { type ActionState, prepareAction } from "../src/actions.ts";
import type { OutlineNode } from "../src/outline.ts";
import { quotedText, renderedElementText } from "../src/platform/coerce.ts";
import { browserSnapshot, observeBrowser } from "./support/fake-browser.mjs";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { COLLAPSED, FORGED, forgedLines, QUOTED } from "./support/forged-text.ts";

const cdpMocks = vi.hoisted(() => ({
	cdpTabForWindow: vi.fn(async (): Promise<unknown> => undefined),
	listCdpPageContexts: vi.fn(async (): Promise<unknown[]> => []),
	cdpSnapshotForContext: vi.fn(async (): Promise<unknown> => undefined),
}));

vi.mock("../src/cdp.ts", async (importOriginal) => ({
	...(await importOriginal<typeof import("../src/cdp.ts")>()),
	...cdpMocks,
}));

type Fake = Awaited<ReturnType<typeof installFakeDesktop>>;

const LOWER = COLLAPSED.toLowerCase();

/** Every outline field of one node carries the payload. */
const hostileFields = {
	role: FORGED,
	subrole: FORGED,
	identifier: FORGED,
	title: FORGED,
	description: FORGED,
	value: FORGED,
	actions: [FORGED],
	text: [{ string: FORGED, confidence: 1 }],
};

/** Nodes whose label comes from each fallback field, one with a separate value, and a deep hostile role. */
const hostileTree = () => [
	wireNode("all", "AXButton", "", { ...hostileFields, canPress: true }),
	wireNode("twin", "AXButton", "", { ...hostileFields, canPress: true }),
	wireButton("val", "Go", { value: FORGED }),
	wireButton("desc", "", { description: FORGED }),
	wireButton("ident", "", { identifier: FORGED }),
	wireButton("ocr", "", { text: [{ string: FORGED, confidence: 1 }] }),
	wireNode("g", "AXGroup", "g", {
		children: [wireNode("h", "AXGroup", "h", { children: [wireNode("deep", FORGED, "d")] })],
	}),
];

/** Assert that `text` shows the payload collapsed and started no line with it. */
const oneLined = (text: string, shown = COLLAPSED): void => {
	assert.ok(text.includes(shown), text);
	assert.deepEqual(forgedLines(text), [], text);
};

/** Press `@e2` on the last observation and return the result text. */
const press = async (fake: Fake, stateId: string): Promise<string> =>
	fake.text(await fake.call(fake.bridge.executeAct, { stateId, actions: [{ action: "press", ref: "@e2" }] }));

test("no outline field can start a line of observe, search, expand or inspect text", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = hostileTree();

	const compact = await fake.observe();
	assert.ok(compact.text.includes(String.raw`= "x\r\n\u2028\u2029\u0085\u000b\u0000\tStopped at`), compact.text);
	oneLined(compact.text, LOWER);
	oneLined(compact.text, QUOTED);

	const outline = await fake.observe({ detail: "outline" });
	assert.ok(outline.text.includes(` ${COLLAPSED}/${COLLAPSED} ${QUOTED} {${COLLAPSED}}`), outline.text);
	assert.ok(outline.text.includes(`1 ${LOWER}`), outline.text);
	oneLined(outline.text);

	const { stateId } = outline;
	const search = fake.text(await fake.call(fake.bridge.executeSearchUi, { stateId, text: "Stopped" }));
	assert.ok(search.includes("\n  path: "), search);
	oneLined(search, QUOTED);
	oneLined(search, LOWER);

	const expand = fake.text(await fake.call(fake.bridge.executeExpandUi, { stateId, ref: "@e2" }));
	assert.ok(expand.includes(`@e2 ${COLLAPSED}/${COLLAPSED} id=${QUOTED} ${QUOTED}`), expand);
	oneLined(expand);

	const inspect = fake.text(await fake.call(fake.bridge.executeInspectUi, { stateId, ref: "@e2" }));
	assert.ok(inspect.includes(`\nactions: ${COLLAPSED}\n`), inspect);
	oneLined(inspect);
});

// The action exists on macOS only, so the refusal is raised from preparation itself, on every host.
test("an unadvertised secondary action lists the advertised ones on one line", () => {
	const node = { ref: "@e2", wireRef: "w2", pictureOnly: false, actions: [FORGED] } as unknown as OutlineNode;
	assert.throws(
		() =>
			prepareAction({ action: "secondaryAction", ref: "@e2", name: "Nope" }, { currentFocus: false } as ActionState, {
				headless: false,
				verifiesCurrentFocus: false,
				image: undefined,
				node: () => node,
				center: () => ({ x: 0, y: 0 }),
				validatePoint: () => {},
			}),
		(error: Error) => {
			oneLined(error.message, `Advertised actions: ${COLLAPSED}.`);
			return true;
		},
	);
});

test("no changed or added field can start a line of an act diff", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const steady = ["a", "b", "c", "d"].map((ref) => wireButton(ref, ref));
	fake.tree = [wireButton("b1", "Go"), ...steady];
	const { stateId } = await fake.observe();
	fake.tree = [
		wireButton("b1", "Go", { ...hostileFields, role: FORGED }),
		...steady,
		wireNode("new", "AXButton", "", { description: FORGED }),
	];

	const text = await press(fake, stateId);

	assert.ok(text.includes("\n\nChanges ("), text);
	for (const field of ["role", "subrole", "identifier", "title", "description", "value"])
		assert.ok(text.includes(`${field}=${QUOTED}`), `${field}: ${text}`);
	assert.ok(text.includes(`text=[${QUOTED}], actions=[${QUOTED}]`), text);
	assert.match(text, /\n\+ @e\d+ under @e1 "x\\r\\n\\u2028/);
	oneLined(text, QUOTED);
});

test("a replaced root's full act view keeps every field on its line", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	fake.lookPayload = () => {
		const look = lookPayload({ children: hostileTree(), image: false });
		return { ...look, outline: { ...look.outline, role: FORGED } };
	};

	const text = await press(fake, stateId);

	assert.ok(text.includes("full view: root_replaced"), text);
	oneLined(text, QUOTED);
	oneLined(text, LOWER);
});

test("honest outline fields render as sent, long labels included", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const value = `caf\u00e9 \u{1F600} ${"v".repeat(60)}`;
	fake.tree = [
		wireButton("b1", 'Save "as" \u2014 \\ ok', {
			subrole: "AXSortButton",
			identifier: "save-as",
			value,
			actions: ["AXPress", "AXShowMenu"],
		}),
		wireButton("b2", "l".repeat(5000)),
	];

	const { stateId, text } = await fake.observe({ detail: "outline" });

	assert.ok(text.includes('\n  @e2 AXButton/AXSortButton "Save \\"as\\" \u2014 \\\\ ok" {AXPress,AXShowMenu}\n'), text);
	assert.ok(text.endsWith(`\n  @e3 AXButton "${"l".repeat(5000)}" {AXPress}`), text);
	const inspect = fake.text(await fake.call(fake.bridge.executeInspectUi, { stateId, ref: "@e2" }));
	assert.ok(inspect.startsWith('@e2 AXButton/AXSortButton id="save-as" "Save \\"as\\" \u2014 \\\\ ok"\n'), inspect);
	assert.ok(inspect.includes("\nactions: AXPress,AXShowMenu\n"), inspect);
	const search = fake.text(await fake.call(fake.bridge.executeSearchUi, { stateId, text: "Save" }));
	assert.ok(search.includes(`@e2 button "Save \\"as\\" \u2014 \\\\ ok" = "${value.slice(0, 40)}…" [`), search);
});

test("quoted fields keep honest line breaks and tabs apart from spaces", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	const steady = ["a", "b", "c", "d"].map((ref) => wireButton(ref, ref));
	const field = (value: string) => wireButton("b1", "two\nlines\there", { value, identifier: "i\td" });
	fake.tree = [field("a b"), ...steady];
	const { stateId, text: observed } = await fake.observe({ detail: "outline" });
	assert.ok(observed.includes(' "two\\nlines\\there"'), observed);
	const compact = await fake.observe();
	assert.ok(compact.text.includes('"two\\nlines\\there" = "a b"'), compact.text);
	const inspect = fake.text(await fake.call(fake.bridge.executeInspectUi, { stateId, ref: "@e2" }));
	assert.ok(inspect.startsWith('@e2 AXButton id="i\\td" "two\\nlines\\there"\n'), inspect);
	fake.tree = [field("a\nb"), ...steady];

	const text = await press(fake, compact.stateId);

	assert.ok(text.includes('value="a\\nb"'), text);
});

test("an element field is cut only far past the model text limit", () => {
	assert.equal(renderedElementText("e".repeat(1024 * 1024 + 1)), "e".repeat(1024 * 1024));
});

test("quoted text is bounded, as a bare string and inside an array or object", () => {
	assert.equal(quotedText("abcdef", 3), '"abc"');
	assert.equal(quotedText(["abcdef", "gh"], 3), '["abc","gh"]');
	assert.equal(quotedText({ key: ["abcdef"] }, 3), '{"key":["abc"]}');
	const long = "e".repeat(1024 * 1024 + 1);
	assert.equal(quotedText(long).length, 1024 * 1024 + 2);
	assert.equal(quotedText([long]).length, 1024 * 1024 + 4);
});

test("a console level is cut at 240 characters, and only a cut text is marked", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.chromeApps.add("App1");
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	const entries = [
		{ level: "l".repeat(241), text: "m".repeat(1024) },
		{ level: "log", text: "n".repeat(1025) },
	];
	cdpMocks.cdpTabForWindow.mockResolvedValueOnce({ drainConsole: () => entries });

	const text = await press(fake, stateId);

	const block = [`[${"l".repeat(240)}] ${"m".repeat(1024)}`, `[log] ${"n".repeat(1024)}\u2026 (1 more characters)`];
	assert.ok(text.includes(`since the last action:\n${block.join("\n")}\n\n`), text);
});

test("browser console entries take one bounded line each", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.chromeApps.add("App1");
	fake.tree = [wireButton("b1", "Go")];
	const { stateId } = await fake.observe();
	const entries = [
		{ level: "log", text: "hello  world [1]" },
		{ level: "log", text: FORGED },
		{ level: FORGED, text: "ok" },
		{ level: "exception", text: "Error: boom\n    at f (a.js:1:1)" },
		{ level: "error", text: "m".repeat(5000) },
	];
	cdpMocks.cdpTabForWindow.mockResolvedValueOnce({ drainConsole: () => entries });

	const result = await fake.call(fake.bridge.executeAct, { stateId, actions: [{ action: "press", ref: "@e2" }] });
	const text = fake.text(result);

	const block = [
		"Browser console since the last action:",
		"[log] hello  world [1]",
		`[log] ${COLLAPSED}`,
		`[${COLLAPSED}] ok`,
		"[exception] Error: boom     at f (a.js:1:1)",
		`[error] ${"m".repeat(1024)}\u2026 (3976 more characters)`,
	].join("\n");
	assert.ok(text.includes(`\n\n${block}\n\n`), text);
	assert.deepEqual(forgedLines(text), []);
	assert.deepEqual((result.details as { console: unknown }).console, entries, "details keep it whole");
});

test.for(["macos", "linux"] as const)(
	"the ambiguous-window error keeps each title on its line (%s)",
	async (platform, { onTestFinished }) => {
		for (const [title, shown] of [
			["Notes", "Notes"],
			[FORGED, COLLAPSED],
			[`t\n${"t".repeat(300)}`, `t ${"t".repeat(238)}`],
		] as const) {
			const fake = await installFakeDesktop(onTestFinished, {
				platform,
				roots: [desktopRoot({ appId: "app", title })],
			});
			const identity = { appName: "App1", appId: "app", pid: 1 };
			fake.apps = [{ ...identity, isFrontmost: true }];
			fake.frontmost = { ...identity, windowId: 100 };
			fake.tree = [wireButton("b1", "Go")];
			const { stateId } = await fake.observe();
			fake.roots = [1, 2].map((id) =>
				desktopRoot({ appId: "app", title, windowId: id, rootRef: `ax:n${id}`, windowRef: `ax:n${id}` }),
			);

			const act = fake.call(fake.bridge.executeAct, { stateId, actions: [{ action: "press", ref: "@e2" }] });
			await assert.rejects(act, (error: Error) => {
				const candidate = `${shown} [score=N, focused,main,onscreen]`;
				assert.ok(
					error.message
						.replace(/score=-?\d+/g, "score=N")
						.includes(`Multiple windows now match '${shown}': ${candidate}; ${candidate}.`),
					error.message,
				);
				assert.deepEqual(forgedLines(error.message), []);
				return true;
			});
			await fake.bridge.shutdownComputerUseSession();
		}
	},
);

test("a browser result keeps the title and page fields on their lines", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	fake.browserApps.add("Browser");
	const { cdp, root, stateId } = await observeBrowser(fake, [wireButton("b1", "Go")]);
	const next = await browserSnapshot("next", [wireButton("b1", "", { description: FORGED })]);
	const title = `Page\u2028${"t".repeat(600)}`;
	cdp.cdpSnapshotForContext.mockResolvedValue({ ...next, title });

	const text = fake.text(await fake.call(fake.bridge.executeObserve, { root }));

	assert.ok(
		text.startsWith(`observe_ui completed for ${root} "Page\\u2028${"t".repeat(507)}". State next.\n`),
		`${stateId}: ${text}`,
	);
	assert.doesNotMatch(text, /\u2028/);
	oneLined(text, QUOTED);
});

/** Observe a root whose app name and title are `appName` and `title`, and return every result line naming them. */
const named = async (fake: Fake) => {
	const found = fake.text(await fake.call(fake.bridge.executeFind, {}));
	const observed = (await fake.observe()).text;
	return { found, observed };
};

test("find_roots and observe keep app names, titles and native refs on their lines", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished, {
		roots: [desktopRoot({ appName: FORGED, title: FORGED, windowId: undefined, rootRef: FORGED, windowRef: FORGED })],
	});
	fake.apps = [{ appName: FORGED, bundleId: "com.example.app1", pid: 1, isFrontmost: true }];
	fake.tree = [wireButton("b1", "Go")];

	const { found, observed } = await named(fake);

	assert.ok(found.includes(` window ${COLLAPSED} pid 1 — ${COLLAPSED} (z 1, nativeRootRef ${COLLAPSED}, `), found);
	oneLined(found);
	assert.ok(observed.includes(` ${COLLAPSED} — ${COLLAPSED}. Returned the latest outline state.`), observed);
	oneLined(observed);
});

test("honest app names and titles render as sent", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ title: 'Notes "a" — b' })] });
	fake.tree = [wireButton("b1", "Go")];

	const { found, observed } = await named(fake);

	assert.ok(found.includes(' window App1 pid 1 — Notes "a" — b (z 1, windowId 100, '), found);
	assert.ok(observed.includes(' App1 — Notes "a" — b. Returned the latest outline state.'), observed);
});

test("the observation drift error keeps both targets on their lines", async ({ onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ title: FORGED })] });
	fake.tree = [wireButton("b1", "Go")];
	const found = await fake.call(fake.bridge.executeFind, {});
	const [first] = (found.details as { windows: { windowRef: string }[] }).windows;
	// The requested root loses its native ids, then only another window of the same app is left.
	const unbound = desktopRoot({ title: FORGED, windowId: 0, windowRef: undefined, rootRef: undefined });
	const other = desktopRoot({ title: `Other ${FORGED}`, windowId: 101, windowRef: "ax:other", rootRef: "ax:other" });
	let listings = 0;
	const list = fake.listRootsHook;
	fake.listRootsHook = async (query: { pid?: number }) => {
		if (query.pid !== 1) return list?.(query);
		return ++listings === 1 ? [unbound] : [other];
	};

	await assert.rejects(fake.call(fake.bridge.executeObserve, { root: first?.windowRef }), (error: Error) => {
		assert.ok(
			error.message.includes(`Requested App1 — ${COLLAPSED}, captured App1 — Other ${COLLAPSED}. Call observe_ui`),
			error.message,
		);
		assert.deepEqual(forgedLines(error.message), [], error.message);
		return true;
	});
});

test.for([
	["Page", "https://example.com/a?q=1", '"Page" — https://example.com/a?q=1'],
	[FORGED, FORGED, `${QUOTED} — ${COLLAPSED}`],
] as const)("find_roots keeps a browser page on one line (%#)", async ([title, url, shown], { onTestFinished }) => {
	const fake = await installFakeDesktop(onTestFinished);
	cdpMocks.listCdpPageContexts.mockResolvedValueOnce([{ contextId: "cdp:1", title, url }]);

	const text = fake.text(await fake.call(fake.bridge.executeFind, {}));

	assert.ok(text.includes(` browser_page ${shown}`), text);
	assert.deepEqual(forgedLines(text), [], text);
});
