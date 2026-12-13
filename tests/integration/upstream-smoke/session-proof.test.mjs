import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";
import { verifyMarker, verifySession } from "./session-proof.mjs";

const proof = fileURLToPath(new URL("./session-proof.mjs", import.meta.url));

function scratch(t) {
	const owned = makeOwnedTempDir("pi-session-proof-test-");
	t.after(owned.remove);
	return owned.dir;
}

test("verifyMarker accepts only the exact marker", t => {
	const root = scratch(t);
	const path = join(root, "tool-invoked");
	writeFileSync(path, "upstream-smoke-tool:abc\n");
	verifyMarker(path, "abc");
	for (const bad of ["upstream-smoke-tool:abd\n", "upstream-smoke-tool:abc\nx", "upstream-smoke-tool:abc", ""]) {
		writeFileSync(path, bad);
		assert.throws(() => verifyMarker(path, "abc"), /invalid/, JSON.stringify(bad));
	}
	assert.throws(() => verifyMarker(join(root, "missing"), "abc"), /ENOENT/);
});

test("verifySession needs a saved toolResult naming the tool and nonce", t => {
	const root = scratch(t);
	mkdirSync(join(root, "agent", "sessions"), { recursive: true });
	const file = join(root, "agent", "sessions", "s.jsonl");
	const entry = text => JSON.stringify({ type: "message", message: { role: "toolResult", toolName: "upstream_smoke_tool", content: [{ type: "text", text }] } });
	assert.throws(() => verifySession(root, "abc"), /0 session files/);
	writeFileSync(file, `${entry("tool-ran:other")}\nnot json toolResult\n`);
	assert.throws(() => verifySession(root, "abc"), /1 session files/);
	writeFileSync(file, `{"type":"session"}\n${entry("tool-ran:abc")}\n`);
	assert.equal(verifySession(root, "abc"), 1);
});

test("a failed sentinel probe stops the run before the stock executable starts", t => {
	const root = scratch(t);
	const touched = join(root, "stock-ran");
	const fake = join(root, "fake-pi");
	writeFileSync(fake, `#!/bin/sh\ntouch ${touched}\necho 1.9.0\n`);
	chmodSync(fake, 0o755);
	const badFixture = join(root, "fixture.json");
	writeFileSync(badFixture, "{}");
	const result = spawnSync(process.execPath, [proof, fake, badFixture], { encoding: "utf8", env: { TMPDIR: root } });
	assert.equal(result.status, 1);
	assert.match(result.stderr, /stock not executed/);
	assert.equal(existsSync(touched), false);
	const relative = spawnSync(process.execPath, [proof, "pi", badFixture], { encoding: "utf8", env: { TMPDIR: root } });
	assert.match(relative.stderr, /absolute upstream executable/);
	assert.equal(existsSync(touched), false);
});
