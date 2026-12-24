import assert from "node:assert/strict";
import { test } from "vitest";
import { loadCheckout } from "./checkout.ts";

test("all checkout extensions coexist in one stock Pi session", async ({ onTestFinished }) => {
	const { loader, expected, createSession } = await loadCheckout(onTestFinished);
	// An independent product expectation catches a missing manifest declaration too.
	const witness: Record<string, string | null> = {
		"compact-tools": null,
		"computer-use": "find_roots",
		"deferred-context-engine": "search_tools",
		"dev-tools": "git_worktree_list",
		memory: "memory_write",
		"plan-mode": "plan_mode_enter",
		preset: null,
		"session-kit": "monitor_start",
		subagents: "Agent",
		"subscription-router": "subscription_usage",
		todo: "update_steps",
		"web-access": "fetch_content",
	};
	const { extensions, errors, warnings = [] } = loader.getExtensions();
	const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
	console.log(runtime, process.platform, process.arch, extensions.length, "loaded of", expected.length);
	assert.deepEqual(errors, []);
	assert.deepEqual(warnings, []);
	assert.deepEqual(extensions.map((e) => e.resolvedPath).sort(), expected);
	const owners = extensions.map((e) => e.resolvedPath.split("/packages/").at(-1)?.split("/")[0]);
	assert.deepEqual([...owners].sort(), Object.keys(witness).sort());
	extensions.forEach((extension, index) => {
		const owner = owners[index];
		assert(owner);
		const tool = witness[owner];
		if (tool) assert(extension.tools.has(tool), `${owner} missing ${tool}`);
		else assert(extension.handlers.has("session_start"), `Missing ${owner} startup handler`);
	});
	const session = await createSession();
	const issues: unknown[] = [];
	try {
		await session.bindExtensions({ onError: (e) => issues.push(e.error) });
		const registered = extensions.flatMap((e) => [...e.tools.keys()]);
		const tools = new Set(session.getAllTools().map((t) => t.name));
		assert.equal(new Set(registered).size, registered.length, "Duplicate extension tool name");
		assert.deepEqual(
			registered.filter((name) => !tools.has(name)),
			[],
		);
		// Includes deferred tools, which reach the model once promoted.
		assert.deepEqual(
			session.getAllTools().flatMap((t) => (JSON.stringify(t.parameters).includes("~optional") ? [t.name] : [])),
			[],
		);
		console.log(registered.length, "unique extension tools,", tools.size, "including builtins");
	} finally {
		try {
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session.dispose();
		}
	}
	assert.deepEqual(issues, []);
});
