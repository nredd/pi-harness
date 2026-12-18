import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEventResult, ToolInfo } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import planMode from "../src/plan-mode.ts";
import {
	classifyPlanModeTool,
	findBlockedBashOptions,
	findBlockedManageTaskCall,
	findBlockedSshExecCall,
	isAnnotatedReadOnlyTool,
	isPlanManageTaskTool,
	isPlanSessionKitBashTool,
	isPlanSshExecTool,
	isPlanWebTool,
} from "../src/tool-policy.ts";
import {
	defaultPlanModeToolNames,
	filterAvailableSelectedToolNames,
	planModeToolSelection,
	snapshotPlanModeSelectedNames,
	toolPolicyLabel,
} from "../src/tool-selection.ts";
import { builtinTool, createPlanContext, createPlanPi, extensionTool, PLAN_WEB_TOOLS } from "./fixtures/support.ts";

/** The mock event map erases handler results; restore the async tool-call contract for assertions. */
type ToolCallHook = (...args: unknown[]) => Promise<ToolCallEventResult | undefined>;

function annotated(name: string, readOnlyHint?: boolean) {
	return { ...extensionTool(name), annotations: { readOnlyHint } } as ToolInfo;
}

test("extension tools that declare readOnlyHint classify as read-only", () => {
	assert.equal(isAnnotatedReadOnlyTool(annotated("git_status", true)), true);
	assert.equal(classifyPlanModeTool(annotated("git_status", true)), "read-only");
	assert.equal(toolPolicyLabel(annotated("git_status", true)), "read-only (annotated)");
	// Only an explicit true counts; mutating tools stay unannotated and opt-in.
	assert.equal(classifyPlanModeTool(annotated("git_commit", false)), "user-opt-in");
	assert.equal(classifyPlanModeTool(annotated("git_commit", undefined)), "user-opt-in");
	assert.equal(classifyPlanModeTool(extensionTool("plain") as ToolInfo), "user-opt-in");
	// Built-ins keep their own policy regardless of annotations.
	assert.equal(
		classifyPlanModeTool({ ...builtinTool("write"), annotations: { readOnlyHint: true } } as ToolInfo),
		"blocked",
	);
	assert.equal(toolPolicyLabel(builtinTool("read") as ToolInfo), "built-in read-only");
	// Native MCP and other built-in extensions keep needing explicit opt-in; their hints are third-party.
	assert.equal(
		classifyPlanModeTool({
			...builtinTool("mcp__docs__read"),
			sourceInfo: { source: "builtin", scope: "temporary", origin: "top-level", path: "builtin:mcp" },
			annotations: { readOnlyHint: true },
		} as ToolInfo),
		"user-opt-in",
	);
	// Package-installed extensions carry their package source string, not "extension".
	assert.equal(
		classifyPlanModeTool({
			...extensionTool("py_test"),
			sourceInfo: { source: "git:github.com/nredd/pi-dev-tools@v0.2.0", scope: "user", origin: "package", path: "/x" },
			annotations: { readOnlyHint: true },
		} as ToolInfo),
		"read-only",
	);
	// Project-scope extensions could come from an untrusted repository; they keep explicit opt-in.
	assert.equal(
		classifyPlanModeTool({
			...extensionTool("repo_tool"),
			sourceInfo: { source: "auto", scope: "project", origin: "top-level", path: "/repo/.pi/extensions/x.ts" },
			annotations: { readOnlyHint: true },
		} as ToolInfo),
		"user-opt-in",
	);
	// An explicit `-e` on the command line is the user's own choice.
	assert.equal(
		classifyPlanModeTool({
			...extensionTool("cli_tool"),
			sourceInfo: { source: "local", scope: "temporary", origin: "top-level", path: "/x.ts" },
			annotations: { readOnlyHint: true },
		} as ToolInfo),
		"read-only",
	);
	// Missing source metadata is never trusted, annotation or not.
	assert.equal(classifyPlanModeTool({ name: "x", annotations: { readOnlyHint: true } } as ToolInfo), "blocked");
});

test("annotated reads and the separately gated ssh_exec are admitted by default", () => {
	const sshExec = annotated("ssh_exec", false);
	const tools = [
		builtinTool("read"),
		builtinTool("bash"),
		annotated("git_status", true),
		annotated("git_commit", false),
		sshExec,
	] as ToolInfo[];
	assert.equal(isPlanSshExecTool(sshExec), true);
	assert.equal(isPlanSshExecTool(annotated("ssh_exec", true)), true);
	assert.equal(isPlanSshExecTool(annotated("ssh_pull", false)), false);
	// Untrusted sources never get the by-name exception: project scope and built-ins stay opt-in.
	const projectSsh = {
		...annotated("ssh_exec", false),
		sourceInfo: { source: "auto", scope: "project", origin: "top-level", path: "/repo/.pi/extensions/x.ts" },
	} as ToolInfo;
	const builtinSsh = {
		...annotated("ssh_exec", false),
		sourceInfo: { source: "builtin", scope: "temporary", origin: "top-level", path: "builtin:mcp" },
	} as ToolInfo;
	// A project-source tool named `ssh_exec` cannot borrow the exception, even with a read-only hint.
	const projectReadOnlySsh = { ...projectSsh, annotations: { readOnlyHint: true } } as ToolInfo;
	assert.equal(isPlanSshExecTool(projectReadOnlySsh), false);
	assert.equal(classifyPlanModeTool(projectReadOnlySsh), "user-opt-in");
	assert.deepEqual(defaultPlanModeToolNames([projectReadOnlySsh], ["read"]), ["read"]);
	assert.equal(isPlanSshExecTool(projectSsh), false);
	assert.equal(isPlanSshExecTool(builtinSsh), false);
	assert.deepEqual(defaultPlanModeToolNames([projectSsh, builtinSsh], ["read"]), ["read"]);
	// Admission and classification are one decision: a default-admitted `ssh_exec` is not "user opt-in".
	assert.equal(classifyPlanModeTool(sshExec), "read-only");
	assert.equal(toolPolicyLabel(sshExec), "read-only (gated ssh_exec)");
	assert.equal(classifyPlanModeTool(annotated("ssh_pull", false)), "user-opt-in");
	assert.equal(classifyPlanModeTool(projectSsh), "user-opt-in");
	assert.deepEqual(defaultPlanModeToolNames(tools, undefined), ["read", "bash", "git_status", "ssh_exec"]);
	assert.deepEqual(defaultPlanModeToolNames(tools, ["read", "ls"]), ["read", "ls", "git_status", "ssh_exec"]);
	assert.deepEqual(defaultPlanModeToolNames(tools, ["git_status"]), ["git_status", "ssh_exec"]);
});

const WEB_TOOLS = [...PLAN_WEB_TOOLS];

test("trusted pi-web-access tools are admitted by name without an annotation", () => {
	// pi-web-access registers these with no `annotations`, so metadata alone never admits them.
	const web = WEB_TOOLS.map((name) => extensionTool(name));
	for (const tool of web) {
		assert.equal(isAnnotatedReadOnlyTool(tool), false);
		assert.equal(isPlanWebTool(tool), true);
		assert.equal(classifyPlanModeTool(tool), "read-only");
		assert.equal(toolPolicyLabel(tool), "read-only (trusted web)");
	}
	const tools = [builtinTool("read"), builtinTool("bash"), ...web] as ToolInfo[];
	assert.deepEqual(defaultPlanModeToolNames(tools, undefined), ["read", "bash", ...WEB_TOOLS]);
	assert.deepEqual(defaultPlanModeToolNames(tools, ["read"]), ["read", ...WEB_TOOLS]);
	// Backward compatibility: a config that already lists web tools yields each name once.
	assert.deepEqual(defaultPlanModeToolNames(tools, ["read", "web_search"]), [
		"read",
		"web_search",
		...WEB_TOOLS.slice(1),
	]);
	assert.deepEqual(defaultPlanModeToolNames([web[0] as ToolInfo], ["read", "web_search"]), ["read", "web_search"]);
	// A curated `/plan tools` selection wins for the planner: web is not added to it.
	assert.deepEqual([...snapshotPlanModeSelectedNames(tools, { selectedToolNames: ["read"] })], ["read"]);
	assert.deepEqual([...snapshotPlanModeSelectedNames(tools, { defaultPlanTools: ["read"] })], ["read", ...WEB_TOOLS]);
	// An annotated copy keeps the web label: by-name admission wins over the generic hint.
	assert.equal(classifyPlanModeTool(annotated("web_search", true)), "read-only");
	assert.equal(toolPolicyLabel(annotated("web_search", true)), "read-only (trusted web)");
	// By-name admission is not tied to pi-web-access: any trusted tool with a web name is admitted
	// even with `readOnlyHint: false` (documented trade-off, same as `ssh_exec`).
	assert.equal(isPlanWebTool(annotated("fetch_content", false)), true);
	assert.equal(classifyPlanModeTool(annotated("fetch_content", false)), "read-only");
	// The `web_enable` loader is admitted by name too; it only changes the active set.
	assert.equal(classifyPlanModeTool(extensionTool("web_enable")), "read-only");
	assert.equal(toolPolicyLabel(extensionTool("web_enable")), "read-only (trusted web)");
	// Other names stay opt-in, and the other gated or mutating tools are untouched.
	assert.equal(isPlanWebTool(extensionTool("web_fetch")), false);
	assert.equal(classifyPlanModeTool(extensionTool("web_fetch")), "user-opt-in");
	assert.equal(isPlanWebTool(annotated("ssh_exec", false)), false);
	// Untrusted sources never borrow the exception: project scope and built-in (native MCP) stay opt-in.
	const projectWeb = {
		...extensionTool("web_search"),
		sourceInfo: { source: "auto", scope: "project", origin: "top-level", path: "/repo/.pi/extensions/web.ts" },
	} as ToolInfo;
	const mcpWeb = {
		...extensionTool("web_search"),
		sourceInfo: { source: "builtin", scope: "temporary", origin: "top-level", path: "builtin:mcp" },
	} as ToolInfo;
	for (const tool of [projectWeb, mcpWeb]) {
		assert.equal(isPlanWebTool(tool), false);
		assert.equal(classifyPlanModeTool(tool), "user-opt-in");
		assert.deepEqual(defaultPlanModeToolNames([tool], ["read"]), ["read"]);
	}
	assert.equal(
		classifyPlanModeTool({ ...extensionTool("web_search"), sourceInfo: undefined } as unknown as ToolInfo),
		"blocked",
	);
	// Mutating built-ins stay blocked whatever else is admitted.
	assert.equal(classifyPlanModeTool(builtinTool("edit")), "blocked");
	assert.equal(classifyPlanModeTool(builtinTool("write")), "blocked");
});

test("ssh_exec is gated on a configured host and the remote reviewed policy", () => {
	const safe = { ssh: ["home", "nas"] };
	assert.equal(findBlockedSshExecCall({ host: "home", command: "ls /config" }, safe), undefined);
	assert.equal(
		findBlockedSshExecCall({ host: "home", command: "ha core check" }, { ssh: ["home"], ha: ["core check"] }),
		undefined,
	);
	assert.match(findBlockedSshExecCall({ host: "evil", command: "ls" }, safe) ?? "", /not a configured ssh prefix/);
	assert.match(findBlockedSshExecCall({ command: "ls" }, safe) ?? "", /host is required/);
	assert.match(findBlockedSshExecCall({ host: "home", command: "rm -rf ~" }, safe) ?? "", /remote command: rm -rf ~/);
	assert.match(findBlockedSshExecCall({ host: "home", command: "ls; rm x" }, safe) ?? "", /remote command: rm x/);
	assert.match(
		findBlockedSshExecCall({ host: "home", command: "cd /config && ls" }, safe) ?? "",
		/remote command: cd \/config/,
	);
	assert.match(findBlockedSshExecCall({ host: "home", command: "" }, safe) ?? "", /remote command: \(empty command\)/);
	assert.match(findBlockedSshExecCall({ host: "home", command: "ls $(id)" }, safe) ?? "", /remote command/);
	assert.match(
		findBlockedSshExecCall({ host: "home", command: "git -C /x log" }, safe) ?? "",
		/remote command: git -C/,
	);
	assert.match(findBlockedSshExecCall({ host: "home", command: "ls > /tmp/out" }, safe) ?? "", /remote command/);
	assert.match(findBlockedSshExecCall({ host: "home" }, {}) ?? "", /not a configured ssh prefix/);
	// Parameters the gate cannot reason about fail closed.
	assert.match(
		findBlockedSshExecCall({ host: "home", command: "cat", stdin: "rm -rf /" }, safe) ?? "",
		/'stdin' is not allowed/,
	);
	assert.match(findBlockedSshExecCall({ host: "home", command: "ls", env: {} }, safe) ?? "", /'env' is not allowed/);
	assert.equal(findBlockedSshExecCall({ host: "home", command: "ls", cwd: "/config", timeout: 30 }, safe), undefined);
	assert.match(
		findBlockedSshExecCall({ host: "home", command: "ls", cwd: "/config; rm x" }, safe) ?? "",
		/cwd must be a plain path/,
	);
	assert.match(
		findBlockedSshExecCall({ host: "home", command: "ls", cwd: "$(id)" }, safe) ?? "",
		/cwd must be a plain path/,
	);
	for (const input of [null, "ls", 5, ["home"]]) {
		assert.match(findBlockedSshExecCall(input, safe) ?? "", /input is not an object/, JSON.stringify(input));
	}
});

test("configured defaultPlanTools and annotated tools are both admitted through the hook", async () => {
	const agentDir = makeTestTempDir("plan-annotated-defaults-", onTestFinished);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		await writeFile(join(agentDir, "pi-plan-mode.json"), JSON.stringify({ defaultPlanTools: ["read"] }));
		const mock = createPlanPi({
			activeTools: ["read", "grep", "git_status", "git_commit"],
			allTools: [
				builtinTool("read"),
				builtinTool("grep"),
				annotated("git_status", true),
				annotated("git_commit", false),
			],
		});
		planMode(mock.pi);
		const context = createPlanContext();
		const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
		assert.ok(hook);
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await mock.commands.get("plan")?.handler("start", context.ctx);
		assert.equal(await hook({ toolName: "read", input: {} }, context.ctx), undefined);
		assert.equal(await hook({ toolName: "git_status", input: {} }, context.ctx), undefined);
		// The configured list still excludes what it excludes.
		assert.match(
			(await hook({ toolName: "grep", input: {} }, context.ctx))?.reason ?? "",
			/not selected by the Plan policy/,
		);
		assert.match(
			(await hook({ toolName: "git_commit", input: {} }, context.ctx))?.reason ?? "",
			/not selected by the Plan policy/,
		);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("active Plan mode admits annotated tools and gates ssh_exec at the tool hook", async () => {
	const agentDir = makeTestTempDir("plan-annotated-", onTestFinished);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		await writeFile(join(agentDir, "pi-plan-mode.json"), JSON.stringify({ safeSubcommands: { ssh: ["home"] } }));
		const mock = createPlanPi({
			activeTools: ["read", "git_status", "git_commit", "ssh_exec"],
			allTools: [
				builtinTool("read"),
				annotated("git_status", true),
				annotated("git_commit", false),
				annotated("ssh_exec", false),
			],
		});
		planMode(mock.pi);
		const context = createPlanContext();
		const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
		assert.ok(hook);
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await mock.commands.get("plan")?.handler("start", context.ctx);

		assert.equal(await hook({ toolName: "git_status", input: {} }, context.ctx), undefined);
		assert.match(
			(await hook({ toolName: "git_commit", input: {} }, context.ctx))?.reason ?? "",
			/not selected by the Plan policy/,
		);
		assert.equal(
			await hook({ toolName: "ssh_exec", input: { host: "home", command: "ls /config" } }, context.ctx),
			undefined,
		);
		for (const [input, expected] of [
			[{ host: "home", command: "rm -rf ~" }, /Blocked: remote command: rm -rf ~/],
			[{ host: "home", command: "ls; rm x" }, /Blocked: remote command: rm x/],
			[{ host: "evil", command: "ls" }, /not a configured ssh prefix/],
		] as const) {
			const result = await hook({ toolName: "ssh_exec", input }, context.ctx);
			assert.equal(result?.block, true, JSON.stringify(input));
			assert.match(result?.reason ?? "", /^Plan mode blocks ssh_exec/);
			assert.match(result?.reason ?? "", expected);
		}
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("Plan freezes inactive trusted web tools and web_enable so the planner can enable then call them", async () => {
	const agentDir = makeTestTempDir("plan-web-inactive-", onTestFinished);
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = agentDir;
	try {
		// pi-web-access's default `auto` activation: only the loader is active, the four tools are registered.
		const mock = createPlanPi({
			activeTools: ["read", "web_enable"],
			allTools: [
				builtinTool("read"),
				extensionTool("web_enable"),
				...WEB_TOOLS.map((name) => extensionTool(name)),
				extensionTool("other_tool"),
			],
		});
		planMode(mock.pi);
		const context = createPlanContext();
		const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
		assert.ok(hook);
		await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
		await mock.commands.get("plan")?.handler("start", context.ctx);

		assert.equal(await hook({ toolName: "web_enable", input: {} }, context.ctx), undefined);
		// Admitted at freeze, but not callable until the loader activates it.
		assert.match(
			(await hook({ toolName: "web_search", input: {} }, context.ctx))?.reason ?? "",
			/admitted to the active Plan workflow but is currently inactive/,
		);
		mock.pi.setActiveTools(["read", "web_enable", ...WEB_TOOLS]);
		for (const name of WEB_TOOLS) assert.equal(await hook({ toolName: name, input: {} }, context.ctx), undefined, name);
		// An inactive tool outside the web names was never admitted.
		mock.pi.setActiveTools(["read", "web_enable", "other_tool", ...WEB_TOOLS]);
		assert.match(
			(await hook({ toolName: "other_tool", input: {} }, context.ctx))?.reason ?? "",
			/not selected by the Plan policy/,
		);
	} finally {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	}
});

test("inactive trusted web tools stay selectable in planModeToolSelection, startWithTools, toolSummary, and settings toggle-tool (#1686)", async () => {
	const webSearch = extensionTool("web_search");
	const other = extensionTool("other_tool");
	const activeNames = new Set(["read", "web_enable"]);
	const selection = planModeToolSelection(webSearch, activeNames, false);
	assert.equal(selection.disabled, false);
	assert.equal(selection.label, "web_search");
	assert.equal(planModeToolSelection(other, activeNames, false).disabled, true);
	assert.deepEqual(filterAvailableSelectedToolNames(["web_search", "other_tool"], [webSearch, other], activeNames), [
		"web_search",
	]);

	let capturedLaunchOptions:
		| {
				toolSummary(selectedNames: ReadonlySet<string>): string;
				startWithTools(names: string[], signal: AbortSignal): void;
		  }
		| undefined;
	const mock = createPlanPi({
		activeTools: ["read", "web_enable"],
		allTools: [builtinTool("read"), extensionTool("web_enable"), webSearch, other],
	});
	planMode(mock.pi, {
		readSettings: async () => ({ kind: "missing" as const }),
		loadInteractiveUi: async () => {
			const real = await import("../src/interactive-ui.ts");
			return {
				...real,
				showPlanLaunchMenu: async (_ctx, options) => {
					capturedLaunchOptions = options;
					const summary = options.toolSummary(new Set(["read", "web_search", "other_tool"]));
					assert.match(summary, /web_search/);
					assert.doesNotMatch(summary, /other_tool/);
					options.startWithTools(["read", "web_search", "other_tool"], options.signal);
				},
			};
		},
	});
	const context = createPlanContext({ hasUI: true, mode: "tui" });
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("tools", context.ctx);
	assert.ok(capturedLaunchOptions);
	const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
	assert.ok(hook);
	mock.pi.setActiveTools(["read", "web_enable", "web_search"]);
	assert.equal(await hook({ toolName: "web_search", input: {} }, context.ctx), undefined);

	// Settings menu toggle-tool also accepts inactive trusted web tools.
	const settingsDir = makeTestTempDir("plan-web-toggle-", onTestFinished);
	const settingsPath = join(settingsDir, "pi-plan-mode.json");
	const { createTuiHarness } = await import("@narumitw/pi-tui-kit/testing");
	const { showPlanModeSettings } = await import("../src/settings-menu.ts");
	const tui = createTuiHarness();
	const savedPatches: unknown[] = [];
	const menuCtx = createPlanContext({ hasUI: true, mode: "tui", custom: tui.custom });
	const running = showPlanModeSettings(menuCtx.ctx, {
		tools: [webSearch],
		activeToolNames: ["read"],
		signal: new AbortController().signal,
		isCurrent: () => true,
		settingsPath,
		updateSettings: async (patch) => {
			savedPatches.push(patch);
			return { thinkingLevel: "inherit", defaultPlanTools: patch.defaultPlanTools ? [...patch.defaultPlanTools] : [] };
		},
		onSaved: () => {},
	});
	await tui.waitForOpen();
	tui.press("tui.select.down");
	tui.press("tui.select.confirm");
	await tui.waitForPending();
	await tui.waitForOpen();
	tui.press("tui.select.confirm");
	await tui.waitForPending();
	await tui.waitForOpen();
	tui.press("ctrl+c");
	await running;
	assert.equal(savedPatches.length, 1);
});

test("trusted @nredd/pi-session-kit bash and manage_task policies in Plan mode", async () => {
	const sessionKitBash = {
		...extensionTool("bash"),
		sourceInfo: {
			source: "@nredd/pi-session-kit",
			scope: "user",
			origin: "package",
			path: "/checkout/packages/session-kit/src/index.ts",
		},
	} as ToolInfo;
	const untrustedBash = {
		...extensionTool("bash"),
		sourceInfo: { source: "auto", scope: "project", origin: "top-level", path: "/repo/.pi/extensions/bash.ts" },
	} as ToolInfo;
	const otherUserBash = {
		...extensionTool("bash"),
		sourceInfo: { source: "local", scope: "user", origin: "top-level" },
	} as ToolInfo;
	assert.equal(isPlanSessionKitBashTool(sessionKitBash), true);
	assert.equal(isPlanSessionKitBashTool(untrustedBash), false);
	assert.equal(isPlanSessionKitBashTool(otherUserBash), false);
	assert.equal(classifyPlanModeTool(sessionKitBash), "limited");
	assert.equal(toolPolicyLabel(sessionKitBash), "limited (session-kit)");
	assert.deepEqual(defaultPlanModeToolNames([builtinTool("read"), sessionKitBash], undefined), ["read", "bash"]);

	assert.equal(findBlockedBashOptions(null), undefined);
	assert.equal(findBlockedBashOptions({ command: "ls" }), undefined);
	assert.match(findBlockedBashOptions({ command: "ls", isDaemon: true }) ?? "", /isDaemon: true/);
	assert.match(findBlockedBashOptions({ command: "ls", pty: true }) ?? "", /pty: true/);

	const manageTask = extensionTool("manage_task");
	assert.equal(isPlanManageTaskTool(manageTask), true);
	assert.equal(classifyPlanModeTool(manageTask), "read-only");
	assert.equal(toolPolicyLabel(manageTask), "read-only (gated manage_task)");
	assert.equal(findBlockedManageTaskCall({ action: "list" }), undefined);
	assert.equal(findBlockedManageTaskCall({ action: "status", taskId: "t1" }), undefined);
	assert.match(findBlockedManageTaskCall({ action: "send_input" }) ?? "", /send_input/);
	assert.match(findBlockedManageTaskCall({ action: "kill" }) ?? "", /kill/);
	assert.match(findBlockedManageTaskCall({ action: "" }) ?? "", /must be 'list' or 'status'/);
	assert.match(findBlockedManageTaskCall(null) ?? "", /input is not an object/);

	const mock = createPlanPi({
		activeTools: ["read", "bash", "manage_task"],
		allTools: [builtinTool("read"), sessionKitBash, manageTask],
	});
	planMode(mock.pi, { readSettings: async () => ({ kind: "missing" as const }) });
	const context = createPlanContext();
	const hook = mock.handlers.get("tool_call")?.[0] as ToolCallHook | undefined;
	assert.ok(hook);
	await mock.handlers.get("session_start")?.[0]?.({}, context.ctx);
	await mock.commands.get("plan")?.handler("start", context.ctx);

	assert.equal(await hook({ toolName: "bash", input: { command: "git status" } }, context.ctx), undefined);
	assert.match(
		(await hook({ toolName: "bash", input: { command: "git status", isDaemon: true } }, context.ctx))?.reason ?? "",
		/isDaemon: true/,
	);
	assert.match(
		(await hook({ toolName: "bash", input: { command: "git status", pty: true } }, context.ctx))?.reason ?? "",
		/pty: true/,
	);
	assert.equal(await hook({ toolName: "manage_task", input: { action: "list" } }, context.ctx), undefined);
	assert.equal(await hook({ toolName: "manage_task", input: { action: "status" } }, context.ctx), undefined);
	assert.match(
		(await hook({ toolName: "manage_task", input: { action: "send_input" } }, context.ctx))?.reason ?? "",
		/manage_task/,
	);
	assert.match(
		(await hook({ toolName: "manage_task", input: { action: "kill" } }, context.ctx))?.reason ?? "",
		/manage_task/,
	);
});
