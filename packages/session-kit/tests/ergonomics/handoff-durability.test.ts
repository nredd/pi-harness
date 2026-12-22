import {
	closeSync,
	existsSync,
	linkSync,
	lstatSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { type ExtensionContext, type ExtensionFactory, SessionManager } from "@earendil-works/pi-coding-agent";
import { deferred } from "@nredd/pi-test-lib/deferred";
import { fauxAssistantMessage } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness } from "@nredd/pi-test-lib/interactive";
import { runStockPrint, runStockRpc } from "@nredd/pi-test-lib/stock-rpc";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test, vi } from "vitest";
import { handoffKit, openHandoffRuntime } from "../fixtures/handoff.ts";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	return {
		...actual,
		closeSync: vi.fn(actual.closeSync),
		linkSync: vi.fn(actual.linkSync),
		writeFileSync: vi.fn(actual.writeFileSync),
	};
});

/** What `linkSync` throws on a filesystem without hard links. */
function unsupportedLink(): never {
	throw Object.assign(new Error("operation not supported"), { code: "ENOTSUP" });
}

/** Assert the session file holds the header and every entry exactly once. */
function expectWrittenOnce(path: string, sessionManager: ExtensionContext["sessionManager"]): void {
	const written = readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line): unknown => JSON.parse(line));
	const entries = [sessionManager.getHeader(), ...sessionManager.getEntries()];
	expect(written).toEqual(JSON.parse(JSON.stringify(entries)));
}

/** Run an approved `/handoff` in a real interactive host, then hand the host to `check`. */
async function approveHandoff(
	onTestFinished: Parameters<typeof makeTestTempDir>[1],
	options: { beforeApproval?: (sessions: string) => void; extension?: ExtensionFactory },
	check: (host: Awaited<ReturnType<typeof createInteractiveHarness>>, root: string) => Promise<void>,
): Promise<void> {
	const root = makeTestTempDir("handoff-durable-", onTestFinished);
	let mounted: (() => void) | undefined;
	const host = await createInteractiveHarness({
		cwd: root,
		sessionManager: SessionManager.create(root, join(root, "sessions")),
		allowNewSession: true,
		extensionFactories: [
			handoffKit(root),
			...(options.extension ? [options.extension] : []),
			(pi) => {
				pi.on("session_start", (_event, ctx) => {
					const custom = ctx.ui.custom.bind(ctx.ui);
					ctx.ui.custom = (factory, options) =>
						custom((...args) => {
							const component = factory(...args);
							mounted?.();
							return component;
						}, options);
				});
			},
		],
	});
	try {
		host.harness.setResponses([fauxAssistantMessage("before")]);
		await host.submit("source");
		host.harness.setResponses([fauxAssistantMessage("approved-brief")]);
		const ready = new Promise<void>((resolve) => {
			mounted = resolve;
		});
		const command = host.harness.session.prompt("/handoff focus");
		await ready;
		await host.settle();
		options.beforeApproval?.(join(root, "sessions"));
		host.input("\r");
		await command;
		await check(host, root);
	} finally {
		await host.dispose();
	}
}

test("An approved handoff is resumable before the next turn and gains no message", async ({ onTestFinished }) => {
	await approveHandoff(onTestFinished, {}, async (host, root) => {
		const { sessionManager } = host.harness.session;
		const path = sessionManager.getSessionFile();
		if (!path) throw new Error("missing session path");
		const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
		expect(resumed.getSessionFile()).toBe(path);
		expect(resumed.getSessionId()).toBe(sessionManager.getSessionId());
		expect(resumed.getHeader()?.parentSession).toBeDefined();
		expect(resumed.getEntries()).toEqual(sessionManager.getEntries());
		expect(resumed.getEntries().filter((entry) => entry.type === "message" && entry.message.role !== "system")).toEqual(
			[],
		);
		expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("approved-brief");

		host.harness.setResponses([fauxAssistantMessage("next response")]);
		await host.submit("next turn");
		expectWrittenOnce(path, sessionManager);
	});
});

test("An approved handoff survives an exit right after approval", async ({ onTestFinished }) => {
	let root = "";
	let path = "";
	await approveHandoff(onTestFinished, {}, async (host, hostRoot) => {
		root = hostRoot;
		path = host.harness.session.sessionManager.getSessionFile() ?? "";
	});
	const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
	expect(resumed.getSessionFile()).toBe(path);
	expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
});

test("A handoff whose session file cannot be written warns and keeps the new session", async ({ onTestFinished }) => {
	// A file where the session directory belongs makes the write fail.
	const beforeApproval = (sessions: string) => {
		rmSync(sessions, { recursive: true, force: true });
		writeFileSync(sessions, "");
	};
	await approveHandoff(onTestFinished, { beforeApproval }, async (host) => {
		const { sessionManager } = host.harness.session;
		const path = sessionManager.getSessionFile();
		if (!path) throw new Error("missing session path");
		expect(existsSync(path)).toBe(false);
		expect(JSON.stringify(sessionManager.buildSessionContext())).toContain("approved-brief");
		await host.settle();
		expect(host.viewport().join("\n")).toContain("handoff is not saved yet");
	});
});

test("A handoff file Pi cannot reopen is removed, so the next turn saves it", async ({ onTestFinished }) => {
	const reopen = vi.spyOn(SessionManager.prototype, "setSessionFile");
	const beforeApproval = () => {
		reopen.mockImplementationOnce(() => {
			throw new Error("reopen failed");
		});
	};
	try {
		await approveHandoff(onTestFinished, { beforeApproval }, async (host) => {
			const { sessionManager } = host.harness.session;
			const path = sessionManager.getSessionFile();
			if (!path) throw new Error("missing session path");
			expect(existsSync(path)).toBe(false);

			host.harness.setResponses([fauxAssistantMessage("next response")]);
			await host.submit("next turn");
			expectWrittenOnce(path, sessionManager);
		});
	} finally {
		reopen.mockRestore();
	}
});

test("A turn another extension starts at session_start cannot run before the brief is saved", async ({
	onTestFinished,
}) => {
	const held = deferred<void>();
	const release = deferred<void>();
	let savedAtStart = "";
	const extension: ExtensionFactory = (pi) => {
		pi.on("session_start", (event, ctx) => {
			if (event.reason !== "new") return;
			savedAtStart = readFileSync(ctx.sessionManager.getSessionFile() ?? "", "utf8");
			pi.sendMessage({ customType: "other:turn", content: "other", display: false }, { triggerTurn: true });
		});
		pi.on("context", async (_event, ctx) => {
			if (!ctx.sessionManager.getEntries().some((e) => e.type === "custom_message" && e.customType === "other:turn"))
				return;
			held.resolve();
			await release.promise;
		});
	};
	await approveHandoff(onTestFinished, { extension }, async (host, root) => {
		try {
			await held.promise;
			expect(host.harness.session.isStreaming).toBe(true);
			expect(savedAtStart).toContain("approved-brief");
			const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
			expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
			await host.settle();
			expect(host.viewport().join("\n")).toContain("approved-brief");
		} finally {
			host.harness.setResponses([fauxAssistantMessage("other done")]);
			release.resolve();
			await host.harness.session.waitForIdle();
		}
	});
});

/** Run `/handoff` through stock print mode. */
async function printHandoff(
	root: string,
	mode: "text" | "json",
	extension?: ExtensionFactory,
	onStderr?: (text: string) => void,
) {
	const { runtime, cleanup } = await openHandoffRuntime(root, extension);
	try {
		const options = { mode, initialMessage: "source", messages: ["/handoff focus"] };
		return { ...(await runStockPrint(runtime, options, onStderr)), session: runtime.session };
	} finally {
		cleanup();
	}
}

/** The brief's message events among a client's JSON frames. */
function briefEvents(frames: Record<string, unknown>[]): unknown[] {
	return frames
		.filter((frame) => JSON.stringify(frame.message ?? null).includes("session-kit:handoff"))
		.map((frame) => frame.type);
}

test("A stock JSON client receives the brief's message events exactly once", async ({ onTestFinished }) => {
	const root = makeTestTempDir("handoff-events-", onTestFinished);
	const { stdout, stderr } = await printHandoff(root, "json");
	const frames = stdout
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as Record<string, unknown>);
	expect(briefEvents(frames)).toEqual(["message_start", "message_end"]);
	expect(stderr).toBe("");
});

test("A stock RPC client receives the brief's message events exactly once", async ({ onTestFinished }) => {
	const root = makeTestTempDir("handoff-rpc-", onTestFinished);
	const { runtime, cleanup } = await openHandoffRuntime(root);
	try {
		const { lines } = await runStockRpc(
			runtime,
			[
				{ message: "source", settled: (output) => output.lines.some((line) => line.type === "agent_settled") },
				{ message: "/handoff focus", settled: (output) => briefEvents(output.lines).length >= 2 },
			],
			{ onUiRequest: (request) => ({ value: String(request.prefill) }) },
		);
		expect(briefEvents(lines)).toEqual(["message_start", "message_end"]);
		const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
		expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
	} finally {
		cleanup();
	}
});

test("A JSON handoff behind another extension's running turn warns that it is not saved", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("handoff-busy-", onTestFinished);
	const release = deferred<void>();
	let starts = 0;
	const extension: ExtensionFactory = (pi) => {
		pi.on("session_start", () => {
			// The second start is the handoff's new session.
			if (++starts !== 2) return;
			pi.sendMessage({ customType: "other:turn", content: "other", display: false }, { triggerTurn: true });
		});
		pi.on("context", async (_event, ctx) => {
			if (ctx.sessionManager.getEntries().some((e) => e.type === "custom_message" && e.customType === "other:turn"))
				await release.promise;
		});
	};
	// Print mode waits for the other turn, which the warning releases.
	const { stderr } = await printHandoff(root, "json", extension, (text) => {
		if (text.includes("is not saved yet")) release.resolve();
	});
	expect(stderr).toContain("another extension's turn is running");
});

test("A JSON handoff after another extension's finished turn leaves Pi's session file alone", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("handoff-finished-", onTestFinished);
	let starts = 0;
	const { stderr } = await printHandoff(root, "json", (pi) => {
		pi.on("session_start", async (_event, ctx) => {
			if (++starts !== 2) return;
			pi.sendMessage({ customType: "other:turn", content: "other", display: false }, { triggerTurn: true });
			await vi.waitFor(() => expect(ctx.isIdle()).toBe(true));
		});
	});
	expect(stderr).toBe("");
	const resumed = SessionManager.continueRecent(root, join(root, "sessions"));
	const { messages } = resumed.buildSessionContext();
	expect(messages.filter((m) => m.role === "assistant")).toHaveLength(1);
	expect(messages.filter((m) => m.role === "custom" && m.customType === "session-kit:handoff")).toHaveLength(1);
});

test.for(["text", "json"] as const)(
	"A handoff in stock %s print mode reopens with the brief exactly once",
	async (mode, { onTestFinished }) => {
		const root = makeTestTempDir("handoff-print-", onTestFinished);
		const sessions = join(root, "sessions");
		const { exitCode, stderr, session } = await printHandoff(root, mode);
		expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
		const resumed = SessionManager.continueRecent(root, sessions);
		expect(resumed.getSessionFile()).toBe(session.sessionManager.getSessionFile());
		const { messages } = resumed.buildSessionContext();
		expect(messages.filter((m) => m.role === "custom" && m.customType === "session-kit:handoff")).toHaveLength(1);
		expect(messages.filter((m) => m.role === "user")).toEqual([]);
		expect(JSON.stringify(messages)).toContain("approved-brief");
		expect(readdirSync(sessions).filter((name) => name.endsWith(".tmp"))).toEqual([]);
	},
);

test("A handoff in stock print mode that cannot be saved reports on stderr", async ({ onTestFinished }) => {
	const root = makeTestTempDir("handoff-print-", onTestFinished);
	const sessions = join(root, "sessions");
	// A file where the session directory belongs makes the write fail.
	const { exitCode, stderr } = await printHandoff(root, "text", (pi) => {
		pi.on("session_before_switch", () => {
			rmSync(sessions, { recursive: true, force: true });
			writeFileSync(sessions, "");
		});
	});
	expect(exitCode).toBe(0);
	expect(stderr).toContain("handoff is not saved yet");
});

test("A handoff on a filesystem without hard links is still saved before its first turn", async ({
	onTestFinished,
}) => {
	const root = makeTestTempDir("handoff-nolink-", onTestFinished);
	const sessions = join(root, "sessions");
	vi.mocked(linkSync).mockImplementationOnce(unsupportedLink);
	const { stderr } = await printHandoff(root, "text");
	expect(stderr).toBe("");
	const resumed = SessionManager.continueRecent(root, sessions);
	expect(JSON.stringify(resumed.buildSessionContext())).toContain("approved-brief");
	expect(readdirSync(sessions).filter((name) => name.endsWith(".tmp"))).toEqual([]);
});

test("A failed write without hard links leaves no session file", async ({ onTestFinished }) => {
	const root = makeTestTempDir("handoff-nolink-", onTestFinished);
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	vi.mocked(linkSync).mockImplementationOnce(() => {
		vi.mocked(writeFileSync).mockImplementationOnce((descriptor) => {
			actual.writeFileSync(descriptor, '{"type":"sess');
			throw new Error("disk full");
		});
		return unsupportedLink();
	});
	const { stderr, session } = await printHandoff(root, "text");
	expect(stderr).toContain("disk full");
	expect(existsSync(session.sessionManager.getSessionFile() ?? "")).toBe(false);
});

test("A failed close without hard links leaves no session file", async ({ onTestFinished }) => {
	const root = makeTestTempDir("handoff-nolink-", onTestFinished);
	const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
	vi.mocked(linkSync).mockImplementationOnce(() => {
		vi.mocked(closeSync).mockImplementationOnce((descriptor) => {
			actual.closeSync(descriptor);
			throw Object.assign(new Error("EIO: i/o error, close"), { code: "EIO" });
		});
		return unsupportedLink();
	});
	const { stderr, session } = await printHandoff(root, "text");
	expect(stderr).toContain("EIO");
	expect(existsSync(session.sessionManager.getSessionFile() ?? "")).toBe(false);
});

test.for([
	{ links: "with", afterwards: () => {} },
	{ links: "without", afterwards: unsupportedLink },
])(
	"A symlink at the session path is not followed or replaced $links hard links",
	async ({ afterwards }, { onTestFinished }) => {
		const root = makeTestTempDir("handoff-symlink-", onTestFinished);
		const sentinel = join(root, "sentinel");
		writeFileSync(sentinel, "keep");
		const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
		vi.mocked(linkSync).mockImplementationOnce((staged, file) => {
			symlinkSync(sentinel, file);
			afterwards();
			actual.linkSync(staged, file);
		});
		const { stderr, session } = await printHandoff(root, "text");
		expect(stderr).toContain("EEXIST");
		expect(lstatSync(session.sessionManager.getSessionFile() ?? "").isSymbolicLink()).toBe(true);
		expect(readFileSync(sentinel, "utf8")).toBe("keep");
	},
);
