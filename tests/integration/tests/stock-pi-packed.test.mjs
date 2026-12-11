// Opt-in networked contract: exercise an owned packed extension against the isolated stock graph.
import assert from "node:assert/strict";
import { cpSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "../../lib/src/temp-dir.ts";
import { runStockStep } from "./stock-pi-subprocess.mjs";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const fixtures = join(root, "tests/integration/fixtures/stock-pi");
const npm = join(dirname(process.execPath), "npm");

// Networked: broad `node --test` discovery must not start it outside a disposable runner.
const skip = process.env.PI_STOCK_CONTRACT_RUNNER !== "1" && "set PI_STOCK_CONTRACT_RUNNER=1 on a disposable runner";
test("packed todo registers its command through the pinned stock runtime", { skip }, (t) => {
	// Node's test timer cannot interrupt a synchronous child. Cap each step by the remaining budget.
	const deadline = performance.now() + 300_000;
	const run = (binary, args, cwd, env, input) => {
		const remaining = Math.floor(deadline - performance.now());
		assert.ok(remaining > 0, "stock contract exceeded its subprocess budget");
		return runStockStep(binary, args, { cwd, env, input, timeout: Math.min(120_000, remaining) });
	};
	const temp = makeTestTempDir("stock-pi-packed-", (cleanup) => t.after(cleanup));
	const home = join(temp, "home");
	const graph = join(temp, "graph");
	const work = join(temp, "work");
	const cache = join(temp, "cache");
	const config = join(temp, "config");
	const agent = join(temp, "agent");
	for (const path of [home, graph, work, cache, config, agent]) mkdirSync(path);
	const env = {
		HOME: home,
		PATH: `${dirname(process.execPath)}:/usr/bin:/bin`,
		TMPDIR: temp,
		XDG_CONFIG_HOME: config,
		XDG_CACHE_HOME: cache,
		PI_CODING_AGENT_DIR: agent,
		PI_CODING_AGENT_SESSION_DIR: join(temp, "sessions"),
		PI_OFFLINE: "1",
		npm_config_cache: cache,
		npm_config_userconfig: join(home, "npmrc"),
		npm_config_globalconfig: join(home, "npm-globalrc"),
	};
	// Fail before installing or executing stock if either lock or its provenance pins drift.
	run(process.execPath, ["--test", join(root, "tests/integration/tests/stock-pi-lock.test.mjs")], work, env);
	for (const name of ["package.json", "package-lock.json"]) cpSync(join(fixtures, name), join(graph, name));
	run(npm, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], graph, env);
	const packed = run(
		npm,
		["pack", "--ignore-scripts", "--pack-destination", work, "--json", join(root, "packages/todo")],
		work,
		env,
	);
	const result = JSON.parse(packed);
	assert.equal(result.length, 1);
	assert.match(result[0].filename, /^nredd-pi-todo-[0-9][a-zA-Z0-9.-]*\.tgz$/);
	const prefix = join(graph, "node_modules/packed-fixture");
	run(
		npm,
		[
			"install",
			"--prefix",
			prefix,
			"--legacy-peer-deps",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			join(work, result[0].filename),
		],
		work,
		env,
	);
	const packageRoot = join(prefix, "node_modules/@nredd/pi-todo");
	const packageManifest = JSON.parse(readFileSync(join(packageRoot, "package.json")));
	assert.equal(packageManifest.name, "@nredd/pi-todo");
	assert.deepEqual(packageManifest.pi.extensions, ["./src/index.ts"]);
	const extension = join(packageRoot, packageManifest.pi.extensions[0]);
	const names = ["pi-coding-agent", "pi-agent-core", "pi-ai", "pi-tui"];
	const resolver = join(dirname(extension), "stock-resolution-probe.mjs");
	writeFileSync(
		resolver,
		"console.log(JSON.stringify(process.argv.slice(2).map((name) => import.meta.resolve(name))));\n",
	);
	const within = (base, path) => {
		const inside = relative(base, path);
		return Boolean(inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
	};
	const checkResolution = () => {
		const resolved = JSON.parse(
			run(process.execPath, [resolver, ...names.map((name) => `@earendil-works/${name}`)], work, env),
		);
		for (const [index, name] of names.entries()) {
			const location = realpathSync(fileURLToPath(resolved[index]));
			const expected = join(realpathSync(graph), "node_modules/@earendil-works", name);
			assert.equal(realpathSync(expected), expected, `unexpected package slot: ${name}`);
			assert.ok(within(expected, location), `unexpected resolution: ${name}`);
			const manifest = JSON.parse(readFileSync(join(expected, "package.json")));
			assert.equal(manifest.name, `@earendil-works/${name}`);
			assert.equal(manifest.version, "1.9.0");
		}
	};
	checkResolution();
	const target = join(graph, "node_modules/@earendil-works/pi-ai");
	const backup = `${target}.backup`;
	const manifestPath = join(target, "package.json");
	const manifest = readFileSync(manifestPath);
	try {
		const wrong = JSON.parse(manifest);
		wrong.version = "0.0.0";
		writeFileSync(manifestPath, JSON.stringify(wrong));
		assert.throws(checkResolution, /0\.0\.0/);
	} finally {
		writeFileSync(manifestPath, manifest);
	}
	const ambient = join(temp, "ambient-pi-ai");
	renameSync(target, backup);
	try {
		assert.throws(checkResolution, /Cannot find package '@earendil-works\/pi-ai'/);
		cpSync(backup, ambient, { recursive: true });
		symlinkSync(ambient, target, "dir");
		assert.throws(checkResolution, /unexpected package slot/);
		rmSync(target);
		symlinkSync(backup, target, "dir");
		assert.throws(checkResolution, /unexpected package slot/);
	} finally {
		rmSync(target, { force: true });
		renameSync(backup, target);
	}
	const nested = join(prefix, "node_modules/@earendil-works/pi-ai");
	mkdirSync(dirname(nested), { recursive: true });
	symlinkSync(ambient, nested, "dir");
	try {
		assert.throws(checkResolution, /unexpected resolution/);
	} finally {
		rmSync(nested);
	}
	checkResolution();
	const core = join(graph, "node_modules/@earendil-works/pi-coding-agent");
	const coreManifest = JSON.parse(readFileSync(join(core, "package.json")));
	const cli = realpathSync(join(core, coreManifest.bin.pi));
	assert.ok(within(realpathSync(core), cli), "stock CLI escaped the pinned package");
	const commands = (packages) => {
		writeFileSync(join(agent, "settings.json"), JSON.stringify({ packages }));
		const output = run(
			process.execPath,
			[cli, "--mode", "rpc", "--no-session", "--no-approve", "-nc", "-ns", "-np", "--no-themes", "--no-mcp"],
			work,
			env,
			'{"id":"probe","type":"get_commands"}\n',
		);
		const response = output
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.find((line) => line.id === "probe");
		assert.equal(response?.success, true);
		return response.data.commands;
	};
	assert.ok(!commands([]).some((command) => command.name === "todos"));
	assert.ok(commands([packageRoot]).some((command) => command.name === "todos" && command.source === "extension"));
});
