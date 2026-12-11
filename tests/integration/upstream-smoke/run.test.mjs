import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeOwnedTempDir } from "../../lib/src/temp-dir.ts";
import fixture from "./fixture.mjs";

const runner = fileURLToPath(new URL("./run.mjs", import.meta.url));

test("fixture registers and invokes its command", async () => {
	const owned = makeOwnedTempDir("pi-fixture-test-");
	const root = owned.dir;
	const cwd = process.cwd();
	try {
		process.chdir(root);
		let command;
		fixture({ registerCommand: (name, definition) => { assert.equal(name, "upstream-smoke"); command = definition; } });
		assert.ok(command);
		await command.handler();
		await assert.rejects(command.handler());
	} finally {
		process.chdir(cwd);
		owned.remove();
	}
});

test("isolates both invocations and rejects wrong versions and failed commands", () => {
	const owned = makeOwnedTempDir("pi-smoke-test-");
	const root = owned.dir;
	try {
		const fake = join(root, "fake");
		writeFileSync(fake, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const expected = ['HOME','PATH','PI_CODING_AGENT_DIR','PI_OFFLINE','PI_SESSION_DIR','TMPDIR','XDG_CACHE_HOME','XDG_CONFIG_HOME','XDG_DATA_HOME'].sort();
if (JSON.stringify(Object.keys(process.env).filter(k => k !== '__CF_USER_TEXT_ENCODING').sort()) !== JSON.stringify(expected)) process.exit(91);
const root = path.dirname(process.env.HOME);
for (const [key, dir] of Object.entries({HOME:'home',PI_CODING_AGENT_DIR:'agent',PI_SESSION_DIR:'sessions',TMPDIR:'tmp',XDG_CACHE_HOME:'cache',XDG_CONFIG_HOME:'config',XDG_DATA_HOME:'data'})) if (process.env[key] !== path.join(root, dir)) process.exit(92);
if (process.cwd() !== path.join(root, 'work', process.argv[2] === '--version' ? '' : 'invocation') || process.env.PI_OFFLINE !== '1' || process.env.PATH !== '/usr/bin:/bin') process.exit(93);
if (process.argv[2] === '--version') { if (fs.existsSync(${JSON.stringify(join(root, "hang"))})) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000); } else { fs.writeFileSync('invoked', 'upstream-smoke\\n'); console.log(fs.readFileSync(${JSON.stringify(join(root, "version"))}, 'utf8')); process.exit(0); } }
if (process.argv[2] !== '--version') {
if (fs.existsSync(${JSON.stringify(join(root, "fail"))})) process.exit(7);
if (fs.existsSync(${JSON.stringify(join(root, "no-marker"))})) process.exit(0);
if (!['--offline','--no-session','--no-extensions','--no-mcp','--no-skills','--no-prompt-templates','--no-themes','--no-context-files','--no-approve','--print','/upstream-smoke'].every(arg => process.argv.includes(arg))) process.exit(94);
const extension = process.argv.indexOf('--extension');
if (extension < 0 || process.argv[extension + 1] !== ${JSON.stringify(fileURLToPath(new URL("./fixture.mjs", import.meta.url)))}) process.exit(95);
fs.writeFileSync(path.join(process.cwd(), 'invoked'), 'upstream-smoke\\n');
}
`);
		chmodSync(fake, 0o755);
		const run = (path = fake) => spawnSync(process.execPath, [runner, path], { encoding: "utf8", env: { ...process.env, TMPDIR: root, SECRET_SENTINEL: "must-not-leak" } });
		writeFileSync(join(root, "version"), "1.9.0");
		const success = run();
		assert.equal(success.status, 0, success.stderr);
		writeFileSync(join(root, "version"), "9.9.9");
		const wrong = run();
		assert.equal(wrong.status, 1);
		assert.match(wrong.stderr, /Expected upstream version/);
		writeFileSync(join(root, "version"), "1.9.0");
		writeFileSync(join(root, "fail"), "");
		const failed = run();
		assert.equal(failed.status, 1);
		assert.match(failed.stderr, /exit 7/);
		unlinkSync(join(root, "fail"));
		writeFileSync(join(root, "no-marker"), "");
		assert.equal(run().status, 1);
		assert.equal(run(join(root, "missing")).status, 1);
		const noArgs = spawnSync(process.execPath, [runner], { encoding: "utf8" });
		assert.equal(noArgs.status, 1);
		assert.match(noArgs.stderr, /absolute upstream executable path/);
		writeFileSync(join(root, "hang"), "");
		const start = Date.now();
		const hung = run();
		assert.equal(hung.status, 1);
		assert.match(hung.stderr, /ETIMEDOUT/);
		assert.ok(Date.now() - start < 40000);
		assert.equal(readdirSync(root).some((name) => name.startsWith("pi-upstream-smoke-")), false);
	} finally {
		owned.remove();
	}
});
