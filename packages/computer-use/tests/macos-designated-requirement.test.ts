import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { onTestFinished, test } from "vitest";
import { main as build, run } from "../scripts/build-native.mjs";
import { CERT_CONFIG } from "../scripts/make-signing-cert.mjs";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));

// No helper is launched; the temporary keychain is removed and the user search list restored.
test.skipIf(process.platform !== "darwin")(
	"macOS helper upgrades retain the signing identity's designated requirement",
	async () => {
		const dir = makeTestTempDir("cu-requirement-", onTestFinished);
		const keychain = path.join(dir, "fixture.keychain-db");
		const command = (name: string, args: string[]) =>
			execFileSync(name, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		const listKeychains = (): string[] =>
			command("security", ["list-keychains", "-d", "user"])
				.split("\n")
				.map((line) => line.trim())
				.filter(Boolean)
				.map((line) => JSON.parse(line));
		const originalKeychains = listKeychains();
		try {
			command("security", ["create-keychain", "-p", "fixture", keychain]);
			command("security", ["set-keychain-settings", "-lut", "3600", keychain]);
			command("security", ["unlock-keychain", "-p", "fixture", keychain]);
			writeFileSync(path.join(dir, "cert.conf"), CERT_CONFIG);
			command("openssl", [
				"req",
				"-x509",
				"-newkey",
				"rsa:2048",
				"-keyout",
				path.join(dir, "key.pem"),
				"-out",
				path.join(dir, "cert.pem"),
				"-days",
				"1",
				"-nodes",
				"-config",
				path.join(dir, "cert.conf"),
			]);
			command("openssl", [
				"pkcs12",
				"-export",
				"-out",
				path.join(dir, "id.p12"),
				"-inkey",
				path.join(dir, "key.pem"),
				"-in",
				path.join(dir, "cert.pem"),
				"-passout",
				"pass:fixture",
				"-legacy",
				"-certpbe",
				"PBE-SHA1-3DES",
				"-keypbe",
				"PBE-SHA1-3DES",
				"-macalg",
				"sha1",
			]);
			command("security", [
				"import",
				path.join(dir, "id.p12"),
				"-k",
				keychain,
				"-P",
				"fixture",
				"-T",
				"/usr/bin/codesign",
			]);
			command("security", ["set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", "fixture", keychain]);
			const fingerprint = command("openssl", [
				"x509",
				"-in",
				path.join(dir, "cert.pem"),
				"-noout",
				"-fingerprint",
				"-sha1",
			])
				.trim()
				.split("=")[1]
				.replaceAll(":", "");
			const root = path.join(dir, "package");
			mkdirSync(root);
			cpSync(path.join(packageRoot, "native", "macos"), path.join(root, "native", "macos"), { recursive: true });
			cpSync(path.join(packageRoot, "package.json"), path.join(root, "package.json"));
			mkdirSync(path.join(root, "scripts"));
			copyFileSync(path.join(packageRoot, "scripts/setup-helper.mjs"), path.join(root, "scripts/setup-helper.mjs"));
			cpSync(path.join(packageRoot, "src/platform/macos"), path.join(root, "src/platform/macos"), { recursive: true });
			const bin = path.join(dir, "bin");
			const home = path.join(dir, "home");
			mkdirSync(bin);
			mkdirSync(home);
			const codesignShim = path.join(bin, "codesign");
			writeFileSync(codesignShim, '#!/bin/sh\nexec /usr/bin/codesign --keychain "$FIXTURE_KEYCHAIN" "$@"\n');
			chmodSync(codesignShim, 0o755);
			const app = path.join(home, "Applications/pi-computer-use.app");
			const prebuilt = path.join(root, "prebuilt/macos", process.arch, "bridge");
			mkdirSync(path.dirname(prebuilt), { recursive: true });
			const requirement = (output: string) =>
				execFileSync("codesign", ["-dr", "-", output], {
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				}).trim();
			const appRequirements: string[] = [];
			const installedExecutables: string[] = [];
			const installedUuids: string[] = [];
			const binaryUuid = (file: string) => {
				const match = command("xcrun", ["dwarfdump", "--uuid", file]).match(/UUID: ([0-9A-F-]+)/);
				assert.ok(match, `missing Mach-O UUID for ${file}`);
				return match[1];
			};
			const signingRun = async (name: string, args: string[]) =>
				run(name, name === "codesign" ? ["--keychain", keychain, ...args] : args);
			const outputs = [path.join(dir, "old-bridge"), path.join(dir, "new-bridge")];
			for (const [index, output] of outputs.entries()) {
				if (index === 1) {
					const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
					manifest.version = "999.0.0";
					writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
				}
				await build(["--output", output, "--sign-identity", fingerprint], {
					rootDir: root,
					tmpdir: dir,
					env: {},
					run: signingRun,
				});
				command("codesign", ["--verify", "--strict", output]);
				copyFileSync(output, prebuilt);
				const result = execFileSync(process.execPath, [path.join(root, "scripts/setup-helper.mjs"), "--postinstall"], {
					encoding: "utf8",
					env: {
						HOME: home,
						TMPDIR: dir,
						PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
						FIXTURE_KEYCHAIN: keychain,
						PI_COMPUTER_USE_HELPER_APP_PATH: app,
						PI_COMPUTER_USE_CODESIGN_IDENTITY: fingerprint,
					},
				});
				assert.match(result, /installed helper app/);
				const installed = path.join(app, "Contents/MacOS/bridge");
				// Bundle signing rewrites the signature; the Mach-O UUID identifies the built executable.
				const uuid = binaryUuid(installed);
				assert.equal(uuid, binaryUuid(output));
				installedUuids.push(uuid);
				installedExecutables.push(createHash("sha256").update(readFileSync(installed)).digest("hex"));
				const version = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version;
				assert.equal(
					command("plutil", [
						"-extract",
						"CFBundleShortVersionString",
						"raw",
						"-expect",
						"string",
						"-n",
						"-o",
						"-",
						"--",
						path.join(app, "Contents/Info.plist"),
					]),
					version,
				);
				if (index === 1) assert.equal(version, "999.0.0");
				command("codesign", ["--verify", "--strict", app]);
				appRequirements.push(requirement(app));
			}
			assert.notEqual(installedExecutables[0], installedExecutables[1]);
			assert.notEqual(installedUuids[0], installedUuids[1]);
			assert.match(appRequirements[0], /^designated => /);
			assert.equal(appRequirements[1], appRequirements[0]);
			command("codesign", ["--verify", "-R", `=${appRequirements[0].slice("designated => ".length)}`, app]);
			const oldRequirement = requirement(outputs[0]);
			assert.match(oldRequirement, /^designated => /);
			assert.equal(requirement(outputs[1]), oldRequirement);
			const expression = `=${oldRequirement.slice("designated => ".length)}`;
			command("codesign", ["--verify", "-R", expression, outputs[1]]);
			const changedIdentifier = path.join(dir, "changed-identifier");
			copyFileSync(outputs[1], changedIdentifier);
			command("codesign", [
				"--keychain",
				keychain,
				"--force",
				"-i",
				"com.example.other",
				"--timestamp=none",
				"--sign",
				fingerprint,
				changedIdentifier,
			]);
			assert.notEqual(requirement(changedIdentifier), oldRequirement);
			assert.throws(() => command("codesign", ["--verify", "-R", expression, changedIdentifier]));
		} finally {
			try {
				if (existsSync(keychain)) command("security", ["delete-keychain", keychain]);
			} finally {
				command("security", ["list-keychains", "-d", "user", "-s", ...originalKeychains]);
				assert.deepEqual(listKeychains(), originalKeychains);
			}
		}
	},
	900_000,
);
