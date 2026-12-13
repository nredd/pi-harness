import assert from "node:assert/strict";
import { test } from "vitest";
import { claimCommand, commandOwner, isCommandRegistered } from "../src/command-registry.js";
import { fmtTokenCount } from "../src/display.js";
import { isTimeoutError, wrapError } from "../src/errors.js";

test("command ownership survives a frozen host API through a weak fallback registry", () => {
	const pi = Object.freeze({}) as never;
	assert.equal(commandOwner(pi, "run"), undefined);
	assert.equal(claimCommand(pi, "run", "builtin"), true);
	assert.equal(commandOwner(pi, "run"), "builtin");
	assert.equal(claimCommand(pi, "run", "saved"), false);
	assert.equal(claimCommand(pi, "run", "builtin"), true);
});

test("isCommandRegistered tolerates a host without getCommands or one that throws", () => {
	assert.equal(isCommandRegistered({} as never, "x"), false);
	assert.equal(
		isCommandRegistered(
			{
				getCommands() {
					throw new Error("not ready");
				},
			} as never,
			"x",
		),
		false,
	);
	assert.equal(isCommandRegistered({ getCommands: () => [{ name: "x" }] } as never, "x"), true);
});

test("fmtTokenCount falls back to 0 for an empty formatter result", () => {
	assert.equal(
		fmtTokenCount(0, 0, () => ""),
		"0 tok",
	);
	assert.equal(
		fmtTokenCount(5, 7, (n) => `${n}`),
		"5 tok · 7 cached",
	);
});

test("wrapError keeps the abort and timeout messages of real errors and names plain-value ones", () => {
	assert.equal(wrapError(new Error("run was aborted")).message, "run was aborted");
	assert.equal(wrapError(new Error("agent timeout after 5s")).message, "agent timeout after 5s");
	const named = new Error("slow");
	named.name = "TimeoutError";
	assert.equal(isTimeoutError(named), true);
	assert.equal(wrapError(named).message, "slow");
});
