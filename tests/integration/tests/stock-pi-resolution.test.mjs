// Synthetic contract tests only. They do not validate an installed stock runtime or its lockfile.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { makeTestTempDir } from "../../lib/src/temp-dir.ts";

const fixture = JSON.parse(
	readFileSync(new URL("../fixtures/stock-pi-resolution-cases.json", import.meta.url), "utf8"),
);
const pins = new Map(
	fixture.packages.map((name, index) => [
		name,
		{
			version: fixture.version,
			origin: `https://registry.example.invalid/${index}.tgz`,
			integrity: `sha512-fixture-${index}`,
		},
	]),
);

function writePackage(root, name, manifest) {
	const directory = join(root, "node_modules", name);
	mkdirSync(directory, { recursive: true });
	writeFileSync(join(directory, "package.json"), JSON.stringify(manifest));
}

// Compare supplied lock evidence, not downloaded bytes or npm's actual lockfile.
function checkResolution(root, importer, evidence) {
	const require = createRequire(join(importer, "entry.cjs"));
	for (const [name, pin] of pins) {
		const manifestPath = realpathSync(require.resolve(`${name}/package.json`));
		const inside = relative(realpathSync(root), manifestPath);
		assert.ok(inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside));
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		assert.equal(manifest.name, name);
		assert.equal(manifest.version, pin.version);
		assert.deepEqual(evidence.get(inside), { origin: pin.origin, integrity: pin.integrity });
	}
}

for (const scenario of fixture.cases) {
	test(`${scenario.id}: ${scenario.expect} when ${scenario.mutation}`, (t) => {
		const temp = makeTestTempDir("pi-resolution-", (cleanup) => t.after(cleanup));
		const root = join(temp, "isolated");
		const importer = join(root, "consumer");
		mkdirSync(importer, { recursive: true });
		const evidence = new Map();
		for (const [name, pin] of pins) {
			writePackage(root, name, { name, version: pin.version });
			evidence.set(join("node_modules", name, "package.json"), { origin: pin.origin, integrity: pin.integrity });
		}
		const name = fixture.packages[0];
		const pin = pins.get(name);
		const packageDir = join(root, "node_modules", name);
		let from = importer;
		switch (scenario.id) {
			case "exact-reviewed-graph":
				break;
			case "wrong-version":
				writePackage(root, name, { name, version: "0.0.0" });
				break;
			case "wrong-installed-name":
				writePackage(root, name, { name: "fixture-fork", version: pin.version });
				break;
			case "fork-alias":
			case "unreviewed-origin":
			case "root-override":
				evidence.set(join("node_modules", name, "package.json"), {
					origin: "https://fork.example.invalid/fixture.tgz",
					integrity: pin.integrity,
				});
				break;
			case "ambient-parent":
				rmSync(packageDir, { recursive: true });
				writePackage(temp, name, { name, version: pin.version });
				break;
			case "ambient-symlink":
				rmSync(packageDir, { recursive: true });
				writePackage(temp, name, { name, version: pin.version });
				symlinkSync(join(temp, "node_modules", name), packageDir, "dir");
				break;
			case "missing-evidence":
				evidence.delete(join("node_modules", name, "package.json"));
				break;
			case "missing-integrity":
				evidence.set(join("node_modules", name, "package.json"), { origin: pin.origin });
				break;
			case "wrong-integrity":
				evidence.set(join("node_modules", name, "package.json"), { origin: pin.origin, integrity: "sha512-other" });
				break;
			case "nested-fork":
				from = join(root, "node_modules", "consumer");
				mkdirSync(from, { recursive: true });
				writePackage(from, name, { name, version: pin.version });
				evidence.set(join("node_modules", "consumer", "node_modules", name, "package.json"), {
					origin: "https://fork.example.invalid/fixture.tgz",
					integrity: pin.integrity,
				});
				break;
			default:
				assert.fail(`Unknown fixture case: ${scenario.id}`);
		}
		const check = () => checkResolution(root, from, evidence);
		if (scenario.expect === "accept") check();
		else {
			assert.equal(scenario.expect, "reject");
			assert.throws(check, assert.AssertionError);
		}
	});
}
