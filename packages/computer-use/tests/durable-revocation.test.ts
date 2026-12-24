import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, onTestFinished, test, vi } from "vitest";
import { type OutlineNode, restoreOutline, type SerializedOutline, serializeOutline } from "../src/outline.ts";
import {
	createFileRevocationLedger,
	loadStoredOutline,
	outlineStoreDir,
	revocationLedgerPath,
	saveStoredOutline,
	sharedStoreLockPath,
	storeRootDir,
} from "../src/outline-store.ts";
import { applyOutputEnvelope, clearStoredOutputs, readStoredOutput } from "../src/output.ts";
import {
	type DeliveryProvenance,
	desktopScopeKey,
	matchesDesktopTargetRootIdentity,
	RevocationRegistry,
	revocation,
	StateRevokedError,
} from "../src/revocation.ts";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";

const fsFaults = vi.hoisted(() => ({
	fsyncThrowAt: 0,
	writeThrowAt: 0,
	unlinkThrowOnce: false,
	lstatThrowOnce: false,
	readThrowAt: 0,
	reverseNextReaddir: false,
	openNonExistThrowOnce: false,
	openDirThrowOnce: false,
	seedLedgerOnFirstLock: "",
	swapLockOnNextRename: "",
}));

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const wrap = {
		...actual,
		fsyncSync: (...args: Parameters<typeof actual.fsyncSync>) => {
			if (fsFaults.fsyncThrowAt > 0) {
				fsFaults.fsyncThrowAt -= 1;
				if (fsFaults.fsyncThrowAt === 0) {
					throw Object.assign(new Error("EINVAL simulated"), { code: "EINVAL" });
				}
			}
			return actual.fsyncSync(...args);
		},
		writeFileSync: (...args: Parameters<typeof actual.writeFileSync>) => {
			if (typeof args[0] === "number" && fsFaults.writeThrowAt > 0) {
				fsFaults.writeThrowAt -= 1;
				if (fsFaults.writeThrowAt === 0) {
					throw new Error("ENOSPC simulated");
				}
			}
			return actual.writeFileSync(...args);
		},
		unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
			if (fsFaults.unlinkThrowOnce) {
				fsFaults.unlinkThrowOnce = false;
				throw new Error("EPERM unlink simulated");
			}
			return actual.unlinkSync(...args);
		},
		lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
			if (fsFaults.lstatThrowOnce) {
				fsFaults.lstatThrowOnce = false;
				throw Object.assign(new Error("EACCES lstat simulated"), { code: "EACCES" });
			}
			return actual.lstatSync(...args);
		},
		readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
			if (fsFaults.readThrowAt > 0) {
				fsFaults.readThrowAt -= 1;
				if (fsFaults.readThrowAt === 0) {
					throw new Error("EIO read simulated");
				}
			}
			return actual.readFileSync(...args);
		},
		readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
			const res = actual.readdirSync(...args);
			if (fsFaults.reverseNextReaddir) {
				fsFaults.reverseNextReaddir = false;
				return [...res].reverse();
			}
			return res;
		}) as typeof actual.readdirSync,
		renameSync: (...args: Parameters<typeof actual.renameSync>) => {
			const res = actual.renameSync(...args);
			if (fsFaults.swapLockOnNextRename) {
				const lockFile = fsFaults.swapLockOnNextRename;
				fsFaults.swapLockOnNextRename = "";
				actual.writeFileSync(
					lockFile,
					JSON.stringify({ pid: 999999, hostHash: "other", token: "other", createdAt: 1 }),
				);
			}
			return res;
		},
		openSync: (...args: Parameters<typeof actual.openSync>) => {
			if (fsFaults.seedLedgerOnFirstLock && args[1] === "wx" && String(args[0]).endsWith("store.lock")) {
				const content = fsFaults.seedLedgerOnFirstLock;
				fsFaults.seedLedgerOnFirstLock = "";
				const ledgerPath = path.join(path.dirname(String(args[0])), "revocation-ledger.json");
				actual.writeFileSync(ledgerPath, content, { mode: 0o600 });
			}
			if (fsFaults.openDirThrowOnce && args[1] === "r") {
				fsFaults.openDirThrowOnce = false;
				throw new Error("EACCES dir open simulated");
			}
			if (fsFaults.openNonExistThrowOnce && args[1] === "wx") {
				fsFaults.openNonExistThrowOnce = false;
				throw Object.assign(new Error("EACCES open simulated"), { code: "EACCES" });
			}
			return actual.openSync(...args);
		},
	};
	return { ...wrap, default: wrap };
});

const PACKAGE_ROOT = fileURLToPath(new URL("../", import.meta.url));
const OUTLINE_STORE_MODULE = path.join(PACKAGE_ROOT, "src", "outline-store.ts");
const REVOCATION_MODULE = path.join(PACKAGE_ROOT, "src", "revocation.ts");
const BRIDGE_MODULE = path.join(PACKAGE_ROOT, "src", "bridge.ts");

function makeOutline(lookId: string, label = "Readable"): SerializedOutline {
	const node: OutlineNode = {
		ref: "@e1",
		wireRef: "w1",
		role: "AXWindow",
		subrole: "",
		identifier: "",
		title: label,
		description: "",
		value: "",
		actions: [],
		canPress: false,
		canFocus: false,
		canSetValue: false,
		canScroll: false,
		canIncrement: false,
		canDecrement: false,
		isTextInput: false,
		focused: false,
		offscreen: false,
		pictureOnly: false,
		truncated: false,
		text: [],
		children: [],
	};
	return serializeOutline({ lookId, root: node, nodes: [node], refToWireRef: new Map(), wireRefToRef: new Map() });
}

function stateKey(stateId: string): string {
	return createHash("sha256").update(stateId).digest("hex").slice(0, 32);
}

function readLedgerRaw(): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(revocationLedgerPath(), "utf8")) as Record<string, unknown>;
}

function spawnWorker(
	agentDir: string,
	script: string,
	payload: Record<string, unknown> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
	const args = process.versions.bun
		? ["--input-type=module", "-e", script]
		: ["--import", "tsx", "--input-type=module", "-e", script];
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, args, {
			cwd: PACKAGE_ROOT,
			env: {
				...process.env,
				PI_CODING_AGENT_DIR: agentDir,
				CU_WORKER_PAYLOAD: JSON.stringify(payload),
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString("utf8");
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString("utf8");
		});
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

function branchWith(...entries: Array<{ toolName: string; details: unknown }>): ExtensionContext {
	return {
		cwd: process.cwd(),
		hasUI: false,
		ui: { notify() {} },
		sessionManager: {
			getBranch: () =>
				entries.map(({ toolName, details }) => ({
					type: "message",
					message: { role: "toolResult", toolName, details: JSON.parse(JSON.stringify(details)) },
				})),
		},
	} as unknown as ExtensionContext;
}

describe("durable revocation ledger and shared-store locking (#1922)", () => {
	let agentDir: string;

	beforeEach(() => {
		agentDir = makeTestTempDir("cu-durable-rev-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		onTestFinished(() => {
			fsFaults.fsyncThrowAt = 0;
			fsFaults.writeThrowAt = 0;
			fsFaults.unlinkThrowOnce = false;
			fsFaults.lstatThrowOnce = false;
			fsFaults.readThrowAt = 0;
			fsFaults.reverseNextReaddir = false;
			fsFaults.openNonExistThrowOnce = false;
			fsFaults.openDirThrowOnce = false;
			fsFaults.seedLedgerOnFirstLock = "";
			fsFaults.swapLockOnNextRename = "";
			clearStoredOutputs();
			vi.unstubAllEnvs();
			vi.restoreAllMocks();
		});
	});

	test("separate ledger survives deleting, evicting, and corrupting all outline files", () => {
		const scope = desktopScopeKey({ pid: 41 });
		const otherScope = desktopScopeKey({ pid: 42 });
		const oldProv = revocation.currentDesktopProvenance({ pid: 41 }, "S-old");
		const otherProv = revocation.currentDesktopProvenance({ pid: 42 }, "S-other");
		assert.equal(saveStoredOutline("S-old", makeOutline("l1"), oldProv), true);
		assert.equal(saveStoredOutline("S-other", makeOutline("l2"), otherProv), true);

		const gen = revocation.recordProtection(scope);
		assert.equal(gen, 1);
		assert.ok(!revocationLedgerPath().startsWith(outlineStoreDir() + path.sep));
		assert.equal(loadStoredOutline("S-old"), undefined);
		assert.ok(loadStoredOutline("S-other"));

		// Delete every outline file and confirm the separate ledger watermark survives intact.
		fs.rmSync(outlineStoreDir(), { recursive: true, force: true });
		assert.equal(revocation.isAllowed(oldProv), false);
		assert.equal(revocation.isAllowed(revocation.desktopProvenance(scope, gen)), true);
		assert.equal(revocation.isAllowed(revocation.desktopProvenance(otherScope, 0)), true);
		assert.equal(readLedgerRaw().nextGeneration, 1);
	});

	test("independent child processes share revocation, reject stale writers, and keep unrelated roots restorable", async () => {
		const staleProv = revocation.currentDesktopProvenance({ pid: 101 }, "S-stale");
		const otherProv = revocation.currentDesktopProvenance({ pid: 202 }, "S-other");
		assert.equal(saveStoredOutline("S-stale", makeOutline("l-stale", "SECRET"), staleProv), true);
		assert.equal(saveStoredOutline("S-other", makeOutline("l-other", "OK"), otherProv), true);

		const revokeScript = `
			import { revocation } from ${JSON.stringify(REVOCATION_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			const gen = revocation.recordProtection(p.scope);
			console.log(JSON.stringify({ gen }));
		`;
		const revoked = await spawnWorker(agentDir, revokeScript, { scope: "desktop-pid:101" });
		assert.equal(revoked.code, 0, revoked.stderr);
		assert.equal((JSON.parse(revoked.stdout) as { gen: number }).gen, 1);

		// Parent immediately observes the child process's revocation without restarting.
		assert.equal(revocation.isAllowed(staleProv), false);
		assert.equal(loadStoredOutline("S-stale"), undefined);
		assert.ok(loadStoredOutline("S-other"));

		// Independent stale writer holding pre-revocation provenance fails to commit.
		const staleWriteScript = `
			import { saveStoredOutline, loadStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			const saved = saveStoredOutline(p.stateId, p.outline, p.prov);
			console.log(JSON.stringify({ saved, loaded: loadStoredOutline(p.stateId) ?? null }));
		`;
		const staleAttempt = await spawnWorker(agentDir, staleWriteScript, {
			stateId: "S-stale-2",
			outline: makeOutline("l-stale-2", "STALE-SECRET"),
			prov: staleProv.stateId ? { ...staleProv, stateId: "S-stale-2" } : staleProv,
		});
		assert.equal(staleAttempt.code, 0, staleAttempt.stderr);
		assert.deepEqual(JSON.parse(staleAttempt.stdout), { saved: false, loaded: null });

		// Fresh child process (restart) refuses revoked state while restoring valid post-revocation & unrelated states.
		const postProv = revocation.currentDesktopProvenance({ pid: 101 }, "S-post");
		assert.equal(postProv.generation, 1);
		assert.equal(saveStoredOutline("S-post", makeOutline("l-post", "POST"), postProv), true);

		const restartScript = `
			import { loadStoredOutlineWithProvenance } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			console.log(JSON.stringify({
				stale: loadStoredOutlineWithProvenance("S-stale") ?? null,
				post: loadStoredOutlineWithProvenance("S-post") ?? null,
				other: loadStoredOutlineWithProvenance("S-other") ?? null,
			}));
		`;
		const restarted = await spawnWorker(agentDir, restartScript);
		assert.equal(restarted.code, 0, restarted.stderr);
		const result = JSON.parse(restarted.stdout) as {
			stale: unknown;
			post: { outline: SerializedOutline; provenance: DeliveryProvenance } | null;
			other: { outline: SerializedOutline; provenance: DeliveryProvenance } | null;
		};
		assert.equal(result.stale, null);
		assert.equal(result.post?.outline.lookId, "l-post");
		assert.equal(result.post?.provenance.generation, 1);
		assert.equal(result.other?.outline.lookId, "l-other");
		assert.equal(result.other?.provenance.generation, 0);
	});

	test("concurrent child processes serialize interleaved revocations and writes without losing watermarks", async () => {
		const initialProv = revocation.currentDesktopProvenance({ pid: 300 }, "init");
		const script = `
			import { saveStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			import { revocation } from ${JSON.stringify(REVOCATION_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			if (p.role === "revoke") {
				const gen = revocation.recordProtection(p.scope);
				console.log(JSON.stringify({ role: "revoke", scope: p.scope, gen }));
			} else {
				const saved = saveStoredOutline(p.stateId, p.outline, p.prov);
				console.log(JSON.stringify({ role: "write", stateId: p.stateId, saved }));
			}
		`;
		const tasks: Promise<{ code: number | null; stdout: string; stderr: string }>[] = [];
		for (let i = 0; i < 6; i++) {
			tasks.push(spawnWorker(agentDir, script, { role: "revoke", scope: `desktop-pid:${300 + i}` }));
			tasks.push(
				spawnWorker(agentDir, script, {
					role: "write",
					stateId: `S-race-${i}`,
					outline: makeOutline(`l-${i}`, "RACE"),
					prov: { ...initialProv, scopeKey: "desktop-pid:300", stateId: `S-race-${i}` },
				}),
			);
		}
		const outputs = await Promise.all(tasks);
		for (const out of outputs) assert.equal(out.code, 0, out.stderr);
		const parsed = outputs.map(
			(out) => JSON.parse(out.stdout) as { role: string; gen?: number; stateId?: string; saved?: boolean },
		);
		const gens = parsed
			.filter(
				(entry): entry is { role: string; gen: number } => entry.role === "revoke" && typeof entry.gen === "number",
			)
			.map((entry) => entry.gen);
		assert.deepEqual(
			[...gens].sort((a, b) => a - b),
			[1, 2, 3, 4, 5, 6],
			"every concurrent revocation must claim a distinct monotone generation",
		);
		// Regardless of race ordering, once desktop-pid:300 was revoked, none of its gen-0 writes may load.
		for (let i = 0; i < 6; i++) {
			assert.equal(loadStoredOutline(`S-race-${i}`), undefined);
		}
		assert.equal(readLedgerRaw().nextGeneration, 6);
	});

	test("same-millisecond writes across processes produce strictly ordered filenames without collisions", async () => {
		const prov = revocation.currentDesktopProvenance({ pid: 400 }, "S-dup");
		const fixedNow = 1_700_000_000_000;
		const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
		try {
			assert.equal(saveStoredOutline("S-dup", makeOutline("look-1"), prov), true);
		} finally {
			nowSpy.mockRestore();
		}
		const script = `
			import { saveStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			Date.now = () => p.now;
			const saved = saveStoredOutline(p.stateId, p.outline, p.prov);
			console.log(JSON.stringify({ saved }));
		`;
		const child = await spawnWorker(agentDir, script, {
			now: fixedNow,
			stateId: "S-dup",
			outline: makeOutline("look-2"),
			prov,
		});
		assert.equal(child.code, 0, child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), { saved: true });
		assert.equal(loadStoredOutline("S-dup")?.lookId, "look-2");
		assert.equal(fs.readdirSync(outlineStoreDir()).length, 1);
	});

	test("clean scoped expand_ui persists post-graft outline and refuses stale pre-graft branch lookIds", async () => {
		const pid = 510;
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid })] });
		fake.frontmostPid = pid;
		let children = [wireNode("kid", "AXStaticText", "PRE-GRAFT-SECRET")];
		fake.lookPayload = (request: { scopeRef?: string }) =>
			request.scopeRef === "g"
				? {
						...lookPayload({ lookId: "post-graft", image: false }),
						outline: wireNode("g", "AXGroup", "Group", { children }),
					}
				: lookPayload({
						lookId: "pre-graft",
						children: [wireNode("g", "AXGroup", "Group", { children, truncated: true }), wireButton("b", "Keep")],
					});

		const observed = await fake.observe({ detail: "outline" });
		assert.equal(loadStoredOutline(observed.stateId)?.lookId, "pre-graft");
		children = [];
		const expanded = await fake.call(fake.bridge.executeExpandUi, { stateId: observed.stateId, ref: "@e2" });
		assert.equal(loadStoredOutline(observed.stateId)?.lookId, "post-graft");

		// Restarting from observe_ui + expand_ui restores post-graft outline, never pre-graft secret.
		await fake.bridge.shutdownComputerUseSession();
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: expanded.details },
			),
		);
		const restored = fake.bridge.testing.savedState(observed.stateId);
		assert.equal(restored?.value.kind, "desktop");
		assert.equal(restored?.value.look.lookId, "post-graft");

		// If a branch reports a newer expand_ui lookId than what sits on disk, pre-graft text is refused.
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: { ...(expanded.details as object), lookId: "newer-graft" } },
			),
		);
		assert.equal(fake.bridge.testing.savedState(observed.stateId), undefined);

		// Invalid expand_ui details and duplicate older expand_ui entries are handled safely.
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: { ...(expanded.details as object), lookId: "older-graft" } },
				{ toolName: "expand_ui", details: { ...(expanded.details as object), lookId: "post-graft" } },
				{ toolName: "expand_ui", details: { tool: "expand_ui", stateId: 123, lookId: "ignored" } },
			),
		);
		const restoredMulti = fake.bridge.testing.savedState(observed.stateId);
		assert.equal(restoredMulti?.value.kind, "desktop");
		assert.equal(restoredMulti.value.look.lookId, "post-graft");

		// A fresh child process sees the exact same post-graft state and refuses a fabricated older lookId.
		const restartScript = `
			import { loadStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			console.log(JSON.stringify({ lookId: loadStoredOutline(p.stateId)?.lookId ?? null }));
		`;
		const child = await spawnWorker(agentDir, restartScript, { stateId: observed.stateId });
		assert.equal(child.code, 0, child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), { lookId: "post-graft" });
	});

	test("protected expand_ui graft durably revokes pre-graft state across restart", async () => {
		const pid = 520;
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid })] });
		fake.frontmostPid = pid;
		let protectedNow = false;
		fake.lookPayload = (request: { scopeRef?: string }) =>
			request.scopeRef === "g"
				? {
						...lookPayload({ lookId: "scoped-prot", image: false }),
						outline: wireNode("g", "AXGroup", "Group", {
							children: protectedNow
								? [wireNode("p", "AXSecureTextField", "", { label: "" })]
								: [wireNode("k", "AXStaticText", "Readable")],
						}),
					}
				: lookPayload({
						lookId: "full-before",
						children: [
							wireNode("g", "AXGroup", "Group", {
								truncated: true,
								children: [wireNode("k", "AXStaticText", "Readable")],
							}),
						],
					});

		const observed = await fake.observe({ detail: "outline" });
		assert.ok(loadStoredOutline(observed.stateId));
		protectedNow = true;
		await assert.rejects(
			fake.call(fake.bridge.executeExpandUi, { stateId: observed.stateId, ref: "@e2" }),
			/Scoped expansion encountered protected content/,
		);
		const restartScript = `
			import { reconstructStateFromBranch, testing } from ${JSON.stringify(BRIDGE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			reconstructStateFromBranch({
				cwd: process.cwd(),
				hasUI: false,
				ui: { notify() {} },
				sessionManager: {
					getBranch: () => [{ type: "message", message: { role: "toolResult", toolName: "observe_ui", details: p.details } }],
				},
			});
			console.log(JSON.stringify({ restored: testing.savedState(p.stateId) ?? null }));
		`;
		const child = await spawnWorker(agentDir, restartScript, {
			stateId: observed.stateId,
			details: observed.result.details,
		});
		assert.equal(child.code, 0, child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), { restored: null });
	});

	test("refuses legacy outline files, legacy inline details, swapped scopes, and Windows root mismatches", async () => {
		const pid = 600;
		const prov = revocation.currentDesktopProvenance({ pid }, "S-legacy");
		const dir = outlineStoreDir();
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const legacyName = `0000000000000010-000000-${stateKey("S-legacy")}.json`;
		fs.writeFileSync(path.join(dir, legacyName), JSON.stringify({ stateId: "S-legacy", outline: makeOutline("l") }));
		assert.equal(loadStoredOutline("S-legacy"), undefined);

		// A newer corrupt copy must NOT fall back to an older valid copy of the same stateId.
		assert.equal(saveStoredOutline("S-dup-corrupt", makeOutline("valid"), { ...prov, stateId: "S-dup-corrupt" }), true);
		fs.writeFileSync(path.join(dir, `8000000000000000-000000-${stateKey("S-dup-corrupt")}.json`), "{truncated");
		assert.equal(loadStoredOutline("S-dup-corrupt"), undefined);

		// A stamp at 9999999999999999 (above Number.MAX_SAFE_INTEGER) must preserve 16-digit string width.
		const highStampDir = makeTestTempDir("cu-high-stamp-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", highStampDir);
		const highProv = revocation.currentDesktopProvenance({ pid: 605 }, "S-high");
		fs.mkdirSync(outlineStoreDir(), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(outlineStoreDir(), `9999999999999999-000000-${stateKey("other")}.json`), "{bad");
		assert.equal(saveStoredOutline("S-high", makeOutline("look-high"), highProv), true);
		assert.equal(loadStoredOutline("S-high")?.lookId, "look-high");
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		// Orphan temp files and directories matching entry names are ignored.
		fs.writeFileSync(path.join(dir, `.${legacyName}.9999.tmp`), JSON.stringify({ version: 1 }));
		fs.mkdirSync(path.join(dir, `9999999999999998-000000-${stateKey("S-dir")}.json`));
		assert.equal(loadStoredOutline("S-dir"), undefined);

		// Extra/unknown keys, mismatched ledgerId, wrong kind, bad scopeKey, invalid rootIdentity, future/stale gen all fail.
		const ledger = readLedgerRaw();
		const ledgerId = ledger.ledgerId as string;
		const badRecords = [
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { ...prov, stateId: "S-bad" },
				outline: makeOutline("l"),
				extra: 1,
			},
			{ version: 2, ledgerId, stateId: "S-bad", provenance: { ...prov, stateId: "S-bad" }, outline: makeOutline("l") },
			{
				version: 1,
				ledgerId: "wrong",
				stateId: "S-bad",
				provenance: { ...prov, stateId: "S-bad", ledgerId: "wrong" },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "browser", scopeKey: "cdp:t1", generation: 0, stateId: "S-bad", ledgerId },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "desktop", scopeKey: "bad", generation: 0, stateId: "S-bad", ledgerId },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: {
					kind: "desktop",
					scopeKey: "global",
					generation: 0,
					stateId: "S-bad",
					ledgerId,
					rootIdentity: { domain: "windows:1", id: "hwnd:1" },
				},
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "desktop", scopeKey: "desktop-pid:600", generation: 99, stateId: "S-bad", ledgerId },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "desktop", scopeKey: "desktop-pid:600", generation: 0, stateId: "S-bad", ledgerId: "" },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: {
					kind: "desktop",
					scopeKey: "desktop-pid:600",
					generation: 0,
					stateId: "S-bad",
					ledgerId,
					rootIdentity: { domain: "", id: "hwnd:1" },
				},
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: {
					kind: "desktop",
					scopeKey: "desktop-pid:600",
					generation: 0,
					stateId: "other-state",
					ledgerId,
				},
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "desktop", scopeKey: "desktop-pid:600", generation: 0, stateId: "S-bad", ledgerId },
				outline: { root: {} },
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: { kind: "desktop", scopeKey: "desktop-pid:600", generation: -1, stateId: "S-bad", ledgerId },
				outline: makeOutline("l"),
			},
			{
				version: 1,
				ledgerId,
				stateId: "S-bad",
				provenance: {
					kind: "desktop",
					scopeKey: "desktop-pid:600",
					generation: 0,
					stateId: "S-bad",
					ledgerId,
					extra: 1,
				},
				outline: makeOutline("l"),
			},
		];
		const badPath = path.join(dir, `0000000000000020-000000-${stateKey("S-bad")}.json`);
		for (const body of badRecords) {
			fs.writeFileSync(badPath, JSON.stringify(body));
			assert.equal(loadStoredOutline("S-bad"), undefined);
		}
		assert.equal(saveStoredOutline("S-bad", makeOutline("l"), undefined), false);
		assert.equal(saveStoredOutline("", makeOutline("l"), prov), false);
		assert.equal(saveStoredOutline("S-bad", makeOutline("l"), { ...prov, stateId: "S-bad", ledgerId: "wrong" }), false);
		assert.equal(saveStoredOutline("S-bad", makeOutline("l"), { ...prov, stateId: "S-bad", generation: 99 }), false);
		assert.equal(loadStoredOutline(""), undefined);

		// Symlinked outline file is refused.
		const target = path.join(agentDir, "real.json");
		fs.writeFileSync(
			target,
			JSON.stringify({
				version: 1,
				ledgerId,
				stateId: "S-sym",
				provenance: { ...prov, stateId: "S-sym" },
				outline: makeOutline("l"),
			}),
		);
		fs.symlinkSync(target, path.join(dir, `0000000000000030-000000-${stateKey("S-sym")}.json`));
		assert.equal(loadStoredOutline("S-sym"), undefined);

		// Windows rootIdentity matching helper validates domain/hwnd/ref strictly.
		const winRefA = `@w${((1n << 32n) | 1n).toString()}`;
		const winRefBadNonce = `@w${((0n << 32n) | 1n).toString()}`;
		assert.equal(matchesDesktopTargetRootIdentity(undefined, {}), true);
		assert.equal(
			matchesDesktopTargetRootIdentity({ domain: "other:1", id: "hwnd:5" }, { windowId: 5, nativeWindowRef: winRefA }),
			false,
		);
		assert.equal(
			matchesDesktopTargetRootIdentity(
				{ domain: "windows:1", id: "hwnd:0" },
				{ windowId: 0, nativeWindowRef: winRefA },
			),
			false,
		);
		assert.equal(
			matchesDesktopTargetRootIdentity({ domain: "windows:1", id: "hwnd:5" }, { windowId: 5, nativeWindowRef: "bad" }),
			false,
		);
		assert.equal(
			matchesDesktopTargetRootIdentity(
				{ domain: "windows:1", id: "hwnd:5" },
				{ windowId: 5, nativeWindowRef: winRefBadNonce },
			),
			false,
		);
		assert.equal(
			matchesDesktopTargetRootIdentity(
				{ domain: "windows:1", id: "hwnd:5" },
				{ windowId: 5, nativeWindowRef: winRefA },
			),
			true,
		);

		// reconstructStateFromBranch refuses swapped scopeKey, Windows root mismatch, and concurrent revocation.
		const fake = await installFakeDesktop(onTestFinished, {
			platform: "windows",
			roots: [desktopRoot({ pid: 610, appId: "notes.exe", windowId: 701, rootRef: winRefA, windowRef: winRefA })],
		});
		fake.frontmostPid = 610;
		const swappedProv = revocation.currentDesktopProvenance({ pid: 611 }, "S-swap");
		assert.equal(saveStoredOutline("S-swap", makeOutline("look-swap"), swappedProv), true);
		fake.bridge.reconstructStateFromBranch(
			branchWith({
				toolName: "observe_ui",
				details: {
					target: { app: "App", pid: 610, windowId: 701 },
					capture: { stateId: "S-swap", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
					lookId: "look-swap",
				},
			}),
		);
		assert.equal(fake.bridge.testing.savedState("S-swap"), undefined);

		const winProv = revocation.desktopProvenance(
			"desktop-pid:610",
			0,
			"S-win",
			{ domain: "windows:1", id: "hwnd:701" },
			ledgerId,
		);
		assert.equal(saveStoredOutline("S-win", makeOutline("look-win"), winProv), true);
		fake.bridge.reconstructStateFromBranch(
			branchWith({
				toolName: "observe_ui",
				details: {
					target: { app: "App", pid: 610, windowId: 702, nativeWindowRef: winRefA },
					capture: { stateId: "S-win", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
					lookId: "look-win",
				},
			}),
		);
		assert.equal(fake.bridge.testing.savedState("S-win"), undefined);

		// Even if loadStoredOutlineWithProvenance succeeds right before a racing revoke, isAllowed blocks restore.
		const raceProv = revocation.currentDesktopProvenance({ pid: 610 }, "S-race-restore");
		assert.equal(saveStoredOutline("S-race-restore", makeOutline("look-rr"), raceProv), true);
		const allowSpy = vi.spyOn(revocation, "isAllowed").mockReturnValueOnce(false);
		fake.bridge.reconstructStateFromBranch(
			branchWith({
				toolName: "observe_ui",
				details: {
					target: { app: "App", pid: 610, windowId: 701 },
					capture: { stateId: "S-race-restore", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
					lookId: "look-rr",
				},
			}),
		);
		allowSpy.mockRestore();
		assert.equal(fake.bridge.testing.savedState("S-race-restore"), undefined);

		// Legacy inline outline is refused even when a matching store entry exists.
		fake.bridge.reconstructStateFromBranch(
			branchWith({
				toolName: "observe_ui",
				details: {
					target: { app: "App", pid: 610, windowId: 701 },
					capture: { stateId: "S-race-restore", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
					lookId: "look-rr",
					outline: makeOutline("look-rr"),
				},
			}),
		);
		assert.equal(fake.bridge.testing.savedState("S-race-restore"), undefined);

		// A branch entry omitting lookId still restores when the stored record is valid.
		fake.bridge.reconstructStateFromBranch(
			branchWith({
				toolName: "observe_ui",
				details: {
					target: { app: "App", pid: 610, windowId: 701 },
					capture: { stateId: "S-race-restore", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
				},
			}),
		);
		const restoredNoLook = fake.bridge.testing.savedState("S-race-restore");
		assert.equal(restoredNoLook?.value.kind, "desktop");
		assert.equal(restoredNoLook.value.look.lookId, "look-rr");
	});

	test("corrupt, missing-with-outlines, replaced, rolled-back, and symlinked ledgers fail closed", () => {
		const validProv = revocation.currentDesktopProvenance({ pid: 701 }, "S-ok");
		assert.equal(saveStoredOutline("S-ok", makeOutline("l1"), validProv), true);
		const originalText = fs.readFileSync(revocationLedgerPath(), "utf8");
		const parsed = JSON.parse(originalText) as Record<string, unknown>;

		const corruptVariants = [
			"{bad",
			"[]",
			JSON.stringify({ ...parsed, extra: true }),
			JSON.stringify({ ...parsed, version: 2 }),
			JSON.stringify({ ...parsed, nextGeneration: -1 }),
			JSON.stringify({ ...parsed, maxDesktopRevoked: 5 }),
			JSON.stringify({ ...parsed, maxDesktopPidRevoked: { "desktop-pid:0": 0 } }),
			JSON.stringify({ ...parsed, revokedBefore: { "desktop-pid:1": 1 } }),
			JSON.stringify({ ...parsed, revokedBefore: "bad" }),
			JSON.stringify({ ...parsed, rootDomainsByPid: "bad" }),
			JSON.stringify({
				...parsed,
				nextGeneration: 5,
				maxDesktopRevoked: 5,
				maxDesktopPidRevoked: { "desktop-pid:1": 5 },
				rootDomainsByPid: {
					"desktop-pid:1": {
						d1: { max: 1, roots: { r1: 1 } },
						d2: { max: 2, roots: { r2: 2 } },
						d3: { max: 3, roots: { r3: 3 } },
						d4: { max: 4, roots: { r4: 4 } },
						d5: { max: 5, roots: { r5: 5 } },
					},
				},
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: { "desktop-pid:1": 1 },
				rootDomainsByPid: { "desktop-pid:1": { d1: { max: 1, roots: { r1: 2 } } } },
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: { "desktop-pid:1": 1 },
				rootDomainsByPid: { "desktop-pid:1": { d1: { max: 2, roots: {} } } },
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: { "desktop-pid:1": 1 },
				rootDomainsByPid: { "desktop-pid:1": { d1: { max: 1, roots: {}, extra: true } } },
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				revokedBefore: { "cdp:tab": 2 },
				maxDesktopPidRevoked: {},
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 0,
				revokedBefore: { global: 1 },
				maxDesktopPidRevoked: {},
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: {},
				rootDomainsByPid: { "desktop-pid:0": {} },
			}),
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: {},
				rootDomainsByPid: { "desktop-pid:1": { d1: { max: 1, roots: {} } } },
			}),
		];
		for (const variant of corruptVariants) {
			fs.writeFileSync(revocationLedgerPath(), variant);
			assert.equal(revocation.isAllowed(validProv), false);
			assert.equal(loadStoredOutline("S-ok"), undefined);
			assert.equal(saveStoredOutline("S-ok2", makeOutline("l2"), { ...validProv, stateId: "S-ok2" }), false);
		}
		// Browser/unscoped provenance builders fail closed on corrupt ledger without replacing it.
		fs.writeFileSync(revocationLedgerPath(), "{corrupt");
		assert.throws(() => revocation.browserProvenance("cdp:tab"), StateRevokedError);
		assert.throws(() => revocation.unscopedProvenance(), StateRevokedError);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 701 }), StateRevokedError);
		assert.equal(fs.readFileSync(revocationLedgerPath(), "utf8"), "{corrupt");

		// Restore valid ledger, advance it, then test rollback and ledgerId replacement detection.
		fs.writeFileSync(revocationLedgerPath(), originalText);
		assert.ok(loadStoredOutline("S-ok"));
		const gen1 = revocation.recordProtection("desktop-pid:701");
		assert.equal(gen1, 1);
		const g1Text = JSON.stringify(readLedgerRaw());
		const g1Obj = JSON.parse(g1Text) as Record<string, unknown>;
		fs.writeFileSync(revocationLedgerPath(), originalText);
		assert.equal(revocation.isAllowed(validProv), false);
		assert.equal(loadStoredOutline("S-ok"), undefined);

		// Individual field rollbacks (maxDesktopRevoked, revokedBefore, maxDesktopPidRevoked).
		for (const rolledBack of [
			{ ...g1Obj, maxDesktopRevoked: 0, revokedBefore: {}, maxDesktopPidRevoked: {} },
			{ ...g1Obj, revokedBefore: {} },
			{ ...g1Obj, nextGeneration: 2, maxDesktopRevoked: 2, maxDesktopPidRevoked: {}, revokedBefore: {} },
		]) {
			fs.writeFileSync(revocationLedgerPath(), JSON.stringify(rolledBack));
			assert.equal(revocation.isAllowed(validProv), false);
		}
		fs.writeFileSync(revocationLedgerPath(), g1Text);

		// Replacing ledgerId is rejected.
		const replaced = {
			...readLedgerRaw(),
			ledgerId: randomUUID(),
			nextGeneration: 2,
			maxDesktopRevoked: 2,
			revokedBefore: { "desktop-pid:701": 2 },
			maxDesktopPidRevoked: { "desktop-pid:701": 2 },
			rootDomainsByPid: {},
		};
		fs.writeFileSync(revocationLedgerPath(), JSON.stringify(replaced));
		assert.equal(revocation.isAllowed(validProv), false);

		// Partial rollback on one scope or dropped root domain without folding is rejected even if nextGeneration increases.
		const domainDir = makeTestTempDir("cu-domain-rollback-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", domainDir);
		const rootA = { domain: "windows:1", id: "hwnd:1" };
		const rootB = { domain: "windows:1", id: "hwnd:2" };
		const g1 = revocation.recordProtection("desktop-pid:702", rootA);
		assert.equal(g1, 1);
		const dSnap = readLedgerRaw();
		for (const badDomainRollback of [
			{
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: {},
				revokedBefore: {},
				rootDomainsByPid: {},
			},
			{
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: { "desktop-pid:702": 2 },
				revokedBefore: {},
				rootDomainsByPid: {},
			},
			{
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: { "desktop-pid:702": 2 },
				revokedBefore: {},
				rootDomainsByPid: { "desktop-pid:702": { "windows:1": { max: 0, roots: {} } } },
			},
			{
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: { "desktop-pid:702": 2 },
				revokedBefore: {},
				rootDomainsByPid: { "desktop-pid:702": { "windows:1": { max: 2, roots: { "hwnd:1": 0 } } } },
			},
			{
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: { "desktop-pid:702": 2 },
				revokedBefore: {},
				rootDomainsByPid: { "desktop-pid:702": { "windows:1": { max: 2, roots: {} } } },
			},
		]) {
			fs.writeFileSync(revocationLedgerPath(), JSON.stringify(badDomainRollback));
			assert.equal(revocation.isAllowed(revocation.desktopProvenance("desktop-pid:702", 1, undefined, rootA)), false);
		}
		// Folded domain advancing revokedBefore >= prevDomain.max is accepted as monotone.
		fs.writeFileSync(
			revocationLedgerPath(),
			JSON.stringify({
				...dSnap,
				nextGeneration: 2,
				maxDesktopRevoked: 2,
				maxDesktopPidRevoked: { "desktop-pid:702": 2 },
				revokedBefore: { "desktop-pid:702": 2 },
				rootDomainsByPid: {},
			}),
		);
		assert.equal(revocation.isAllowed(revocation.desktopProvenance("desktop-pid:702", 2, undefined, rootA)), true);
		fs.writeFileSync(revocationLedgerPath(), JSON.stringify(dSnap));
		assert.equal(revocation.isAllowed(revocation.desktopProvenance("desktop-pid:702", 0, undefined, rootB)), false);
		// Valid sibling root remains allowed and persists domain folding across >4 domains in a clean store.
		const foldDir = makeTestTempDir("cu-domain-fold-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", foldDir);
		assert.equal(revocation.recordProtection("desktop-pid:702", rootA), 1);
		assert.equal(revocation.isAllowed(revocation.desktopProvenance("desktop-pid:702", 0, undefined, rootB)), true);
		for (const d of ["windows:2", "windows:3", "windows:4", "windows:5"]) {
			revocation.recordProtection("desktop-pid:702", { domain: d, id: "hwnd:9" });
		}
		const foldedLedger = readLedgerRaw();
		assert.equal(
			Object.keys((foldedLedger.rootDomainsByPid as Record<string, Record<string, unknown>>)["desktop-pid:702"] ?? {})
				.length,
			1,
		);
		assert.ok(((foldedLedger.revokedBefore as Record<string, number>)["desktop-pid:702"] ?? 0) >= 4);

		// Symlinked ledger fails closed without following the target.
		const symLedgerDir = makeTestTempDir("cu-sym-ledger-", onTestFinished);
		const outsideLedger = path.join(symLedgerDir, "outside.json");
		fs.writeFileSync(outsideLedger, originalText);
		vi.stubEnv("PI_CODING_AGENT_DIR", symLedgerDir);
		fs.mkdirSync(storeRootDir(), { recursive: true, mode: 0o700 });
		fs.symlinkSync(outsideLedger, revocationLedgerPath());
		assert.equal(revocation.isAllowed(validProv), false);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);

		// Missing ledger while outlines exist in a fresh directory fails closed without recreating a ledger.
		const missingDir = makeTestTempDir("cu-missing-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", missingDir);
		const missingOutlines = outlineStoreDir();
		fs.mkdirSync(missingOutlines, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(missingOutlines, `0000000000000001-000000-${stateKey("orphan")}.json`), "{}");
		assert.equal(loadStoredOutline("orphan"), undefined);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);
		assert.equal(fs.existsSync(revocationLedgerPath()), false);

		// Deleted ledger after initialization in the same process also fails closed.
		const deletedDir = makeTestTempDir("cu-deleted-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", deletedDir);
		const delProv = revocation.currentDesktopProvenance({ pid: 2 }, "S-del");
		assert.equal(saveStoredOutline("S-del", makeOutline("l"), delProv), true);
		fs.unlinkSync(revocationLedgerPath());
		assert.equal(revocation.isAllowed(delProv), false);
		assert.equal(loadStoredOutline("S-del"), undefined);
		assert.equal(saveStoredOutline("S-del", makeOutline("l"), delProv), false);
	});

	test("deleted-and-recreated ledger rejects old outline files with a different ledgerId", async () => {
		const oldProv = revocation.currentDesktopProvenance({ pid: 720 }, "S-old-ledger");
		assert.equal(saveStoredOutline("S-old-ledger", makeOutline("l1"), oldProv), true);
		const [firstFile] = fs.readdirSync(outlineStoreDir());
		assert.ok(firstFile);
		const savedFile = path.join(outlineStoreDir(), firstFile);
		const savedBytes = fs.readFileSync(savedFile);

		// Simulate wiping the entire cache directory, starting a new process, and re-planting the old outline file.
		fs.rmSync(storeRootDir(), { recursive: true, force: true });
		const script = `
			import fs from "node:fs";
			import path from "node:path";
			import { outlineStoreDir, loadStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			import { revocation } from ${JSON.stringify(REVOCATION_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			revocation.currentDesktopProvenance({ pid: 721 }, "S-new");
			fs.mkdirSync(outlineStoreDir(), { recursive: true, mode: 0o700 });
			fs.writeFileSync(path.join(outlineStoreDir(), p.name), Buffer.from(p.data, "base64"));
			console.log(JSON.stringify({ loaded: loadStoredOutline("S-old-ledger") ?? null }));
		`;
		const child = await spawnWorker(agentDir, script, {
			name: path.basename(savedFile),
			data: savedBytes.toString("base64"),
		});
		assert.equal(child.code, 0, child.stderr);
		assert.deepEqual(JSON.parse(child.stdout), { loaded: null });
	});

	test("recordProtection on a corrupt ledger purges in-memory outputs, taints the store, and throws StateRevokedError", () => {
		const prov = revocation.currentDesktopProvenance({ pid: 750 });
		const huge = "x".repeat(60 * 1024);
		const envelope = applyOutputEnvelope("observe_ui", { content: [{ type: "text", text: huge }], details: {} }, prov);
		const match = /read_text\(\{ ref: "(@o\d+)"/.exec((envelope.content[0] as { text: string }).text);
		assert.ok(match?.[1]);
		const ref = match[1];
		assert.ok(readStoredOutput(ref, 0));

		fs.writeFileSync(revocationLedgerPath(), "{broken");
		assert.throws(() => revocation.recordProtection("desktop-pid:750"), StateRevokedError);
		assert.equal(readStoredOutput(ref, 0), undefined);
		assert.equal(revocation.isAllowed(prov), false);
		assert.equal(fs.readFileSync(revocationLedgerPath(), "utf8"), "{broken");
	});

	test("dead-owner lock is reclaimed cleanly while unparseable, foreign-host, and live-owner locks fail closed", async () => {
		const prov = revocation.currentDesktopProvenance({ pid: 800 }, "S-lock");
		const lockPath = sharedStoreLockPath();
		const hostHash = createHash("sha256")
			.update((await import("node:os")).default.hostname())
			.digest("hex")
			.slice(0, 32);

		// Dead local PID is reclaimed automatically.
		fs.writeFileSync(lockPath, JSON.stringify({ pid: 999_999, hostHash, token: "dead-token", createdAt: Date.now() }), {
			mode: 0o600,
		});
		assert.equal(saveStoredOutline("S-lock", makeOutline("reclaimed"), prov), true);
		assert.equal(fs.existsSync(lockPath), false);
		assert.equal(loadStoredOutline("S-lock")?.lookId, "reclaimed");

		// Unparseable lock fails closed without being deleted.
		const badDir = makeTestTempDir("cu-bad-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", badDir);
		const badProv = revocation.currentDesktopProvenance({ pid: 801 }, "S-bad-lock");
		const nowSpy = vi.spyOn(Date, "now");
		let clock = 1_000;
		nowSpy.mockImplementation(() => {
			clock += 2_600;
			return clock;
		});
		try {
			fs.writeFileSync(sharedStoreLockPath(), "{partial", { mode: 0o600 });
			assert.equal(saveStoredOutline("S-bad-lock", makeOutline("blocked"), badProv), false);
			assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		} finally {
			nowSpy.mockRestore();
		}

		// Foreign-host lock fails closed without being deleted.
		const foreignDir = makeTestTempDir("cu-foreign-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", foreignDir);
		const foreignProv = revocation.currentDesktopProvenance({ pid: 802 }, "S-foreign");
		const nowSpy2 = vi.spyOn(Date, "now");
		let clock2 = 1_000;
		nowSpy2.mockImplementation(() => {
			clock2 += 2_600;
			return clock2;
		});
		try {
			fs.writeFileSync(
				sharedStoreLockPath(),
				JSON.stringify({ pid: 999_999, hostHash: "other-host", token: "tok", createdAt: 1 }),
				{ mode: 0o600 },
			);
			assert.equal(saveStoredOutline("S-foreign", makeOutline("blocked"), foreignProv), false);
			assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		} finally {
			nowSpy2.mockRestore();
		}

		// Live-owner lock (current PID) fails closed without being deleted.
		const liveDir = makeTestTempDir("cu-live-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", liveDir);
		const liveProv = revocation.currentDesktopProvenance({ pid: 803 }, "S-live");
		const nowSpy3 = vi.spyOn(Date, "now");
		let clock3 = 1_000;
		nowSpy3.mockImplementation(() => {
			clock3 += 2_600;
			return clock3;
		});
		try {
			fs.writeFileSync(
				sharedStoreLockPath(),
				JSON.stringify({ pid: process.pid, hostHash, token: "live", createdAt: 1 }),
				{ mode: 0o600 },
			);
			assert.equal(saveStoredOutline("S-live", makeOutline("blocked"), liveProv), false);
			assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		} finally {
			nowSpy3.mockRestore();
		}
	});

	test("finalizeDelivery fails closed with StateRevokedError when saveStoredOutline refuses", async () => {
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid: 850 })] });
		fake.frontmostPid = 850;
		const prov = revocation.currentDesktopProvenance({ pid: 850 }, "S-refused-commit");
		const op = {
			currentTarget: { appName: "App", pid: 850, windowTitle: "Main", windowId: 10 },
			currentCapture: { stateId: "S-refused-commit", width: 10, height: 10, scaleFactor: 1, timestamp: 1 },
			currentLook: {
				lookId: "l",
				capturedAt: 1,
				window: {
					windowId: 10,
					framePoints: { x: 0, y: 0, w: 10, h: 10 },
					scaleFactor: 1,
					isModal: false,
					role: "AXWindow",
					subrole: "",
				},
				outline: makeOutline("l").root,
				timings: {},
			},
			currentOutline: restoreOutline(makeOutline("l")),
		};
		// Let assertAllAllowed pass, then fail the temp-file write (2nd fd write, after the lockfile write).
		fsFaults.writeThrowAt = 2;
		assert.throws(
			() =>
				fake.bridge.testing.finalizeDelivery(
					"observe_ui",
					{ content: [{ type: "text", text: "x" }], details: {} },
					{
						provenances: [prov],
						desktopCommit: {
							state: op,
							stateId: "S-refused-commit",
							resourceKey: "desktop-pid:850",
							epoch: 0,
							provenance: prov,
							previousProvenances: [],
							saveOutline: true,
						},
					},
				),
			StateRevokedError,
		);
		assert.equal(fake.bridge.testing.savedState("S-refused-commit"), undefined);
		assert.equal(loadStoredOutline("S-refused-commit"), undefined);
	});

	test("fault injection and edge paths fail closed cleanly across fsync, lock, stat, read, and expectedLookId", () => {
		const ledger = createFileRevocationLedger();
		assert.equal(ledger.key(), storeRootDir());
		const virginReg = new RevocationRegistry();
		assert.equal(virginReg.desktopProvenance("desktop-pid:1", 0).ledgerId, undefined);
		assert.equal(virginReg.currentDesktopProvenance({ pid: 1 }).ledgerId, undefined);
		assert.throws(() => revocation.desktopProvenance("desktop-pid:1", 0, undefined, undefined, ""), TypeError);

		// Invalid ledgerId and absent ledger with ledgerId are rejected by isAllowed.
		assert.equal(
			revocation.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 0, ledgerId: "" }),
			false,
		);
		assert.equal(
			revocation.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 0, ledgerId: "absent-id" }),
			false,
		);

		// Stale outline record on disk and expectedLookId mismatch/corrupt/unreadable/absent entry fail closed or replace cleanly.
		// Fail the 3rd fsyncSync call (directory fsync after lockfile + temp-file fsync) to cover best-effort dir fsync.
		const prov = revocation.currentDesktopProvenance({ pid: 900 }, "S-edge");
		fsFaults.fsyncThrowAt = 3;
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-1"), prov), true);
		fsFaults.openDirThrowOnce = true;
		assert.equal(saveStoredOutline("S-edge-nodir", makeOutline("look-1"), { ...prov, stateId: "S-edge-nodir" }), true);
		assert.equal(
			saveStoredOutline(
				"S-edge-missing",
				makeOutline("look-1"),
				{ ...prov, stateId: "S-edge-missing" },
				{
					expectedLookId: "look-0",
				},
			),
			true,
		);
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "wrong-look" }), false);
		const edgeFileName = fs.readdirSync(outlineStoreDir()).find((name) => name.endsWith(`-${stateKey("S-edge")}.json`));
		assert.ok(edgeFileName);
		const outlineFile = path.join(outlineStoreDir(), edgeFileName);
		const savedText = fs.readFileSync(outlineFile, "utf8");
		// Read failures on outline files (readThrowAt: 2 skips the ledger read) and reversed readdir order fail/sort cleanly.
		fsFaults.readThrowAt = 2;
		assert.equal(loadStoredOutline("S-edge"), undefined);
		fsFaults.readThrowAt = 2;
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "look-1" }), false);
		fsFaults.reverseNextReaddir = true;
		assert.equal(loadStoredOutline("S-edge")?.lookId, "look-1");
		fs.writeFileSync(outlineFile, "{corrupt");
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "look-1" }), false);
		fs.writeFileSync(outlineFile, savedText);

		// Stale generation in saveStoredOutline and on disk after revocation are refused.
		revocation.recordProtection("desktop-pid:900");
		assert.equal(loadStoredOutline("S-edge"), undefined);
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov), false);
		assert.equal(
			saveStoredOutline("S-edge", makeOutline("look-2"), revocation.currentDesktopProvenance({ pid: 900 }, "S-edge")),
			true,
		);

		// Fault-inject lock write error (1st fd write), non-EEXIST open error, stat error, read error, and unlink error.
		fsFaults.writeThrowAt = 1;
		assert.equal(
			saveStoredOutline("S-edge2", makeOutline("l"), revocation.currentDesktopProvenance({ pid: 901 }, "S-edge2")),
			false,
		);
		fsFaults.openNonExistThrowOnce = true;
		assert.equal(
			saveStoredOutline("S-edge2", makeOutline("l"), revocation.currentDesktopProvenance({ pid: 901 }, "S-edge2")),
			false,
		);
		const prov901 = revocation.currentDesktopProvenance({ pid: 901 }, "S-edge2");
		fsFaults.lstatThrowOnce = true;
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.readThrowAt = 1;
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.unlinkThrowOnce = true;
		assert.equal(
			saveStoredOutline("S-edge3", makeOutline("l"), revocation.currentDesktopProvenance({ pid: 901 }, "S-edge3")),
			true,
		);

		// Pre-existing recover lock and symlinked store.lock are never stolen.
		const recoverDir = makeTestTempDir("cu-recover-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", recoverDir);
		const recoverProv = revocation.currentDesktopProvenance({ pid: 902 }, "S-rec");
		fs.writeFileSync(sharedStoreLockPath(), "{}", { mode: 0o600 });
		fs.writeFileSync(path.join(storeRootDir(), "store.lock.recover"), "", { mode: 0o600 });
		const nowSpy = vi.spyOn(Date, "now");
		let clock = 1_000;
		nowSpy.mockImplementation(() => {
			clock += 2_600;
			return clock;
		});
		try {
			assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
		} finally {
			nowSpy.mockRestore();
		}
		fs.unlinkSync(path.join(storeRootDir(), "store.lock.recover"));
		fs.unlinkSync(sharedStoreLockPath());
		fs.symlinkSync(path.join(recoverDir, "nope"), sharedStoreLockPath());
		const nowSpy2 = vi.spyOn(Date, "now");
		let clock2 = 1_000;
		nowSpy2.mockImplementation(() => {
			clock2 += 2_600;
			return clock2;
		});
		try {
			assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
		} finally {
			nowSpy2.mockRestore();
		}

		// Malformed lock owner shapes fail closed without being reclaimed.
		for (const badOwner of [
			"[]",
			JSON.stringify({ pid: 0, hostHash: "x", token: "t", createdAt: 1 }),
			JSON.stringify({ pid: 999999, hostHash: "", token: "t", createdAt: 1 }),
			JSON.stringify({ pid: 999999, hostHash: "x", token: "t", createdAt: -1 }),
		]) {
			fs.unlinkSync(sharedStoreLockPath());
			fs.writeFileSync(sharedStoreLockPath(), badOwner, { mode: 0o600 });
			const spy = vi.spyOn(Date, "now");
			let c = 1_000;
			spy.mockImplementation(() => {
				c += 2_600;
				return c;
			});
			try {
				assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
			} finally {
				spy.mockRestore();
			}
		}

		// Symlinked store root directory and commitProtection failure fail closed.
		const symDir = makeTestTempDir("cu-sym-root-", onTestFinished);
		const realCache = makeTestTempDir("cu-sym-target-", onTestFinished);
		fs.mkdirSync(path.join(symDir, "cache"), { recursive: true });
		fs.symlinkSync(realCache, path.join(symDir, "cache", "pi-computer-use"));
		vi.stubEnv("PI_CODING_AGENT_DIR", symDir);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);
		assert.throws(() => revocation.recordProtection("desktop-pid:1"), StateRevokedError);
		assert.equal(loadStoredOutline("x"), undefined);

		// Missing ledger on saveStoredOutline refuses cleanly; ensure() racing with an initializer returns the seeded ledger.
		const dirForSave = makeTestTempDir("cu-save-missing-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", dirForSave);
		assert.equal(
			saveStoredOutline("S-init", makeOutline("l"), {
				kind: "desktop",
				scopeKey: "desktop-pid:905",
				generation: 0,
				stateId: "S-init",
				ledgerId: "missing-ledger-id",
			}),
			false,
		);
		const seededId = randomUUID();
		fsFaults.seedLedgerOnFirstLock = JSON.stringify({
			version: 1,
			ledgerId: seededId,
			nextGeneration: 0,
			maxDesktopRevoked: 0,
			revokedBefore: {},
			maxDesktopPidRevoked: {},
			rootDomainsByPid: {},
		});
		assert.equal(revocation.currentDesktopProvenance({ pid: 905 }, "S-init").ledgerId, seededId);
		// Replacing store.lock before unlock leaves the replacement lock untouched.
		const swapDir = makeTestTempDir("cu-swap-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", swapDir);
		const swapProv = revocation.currentDesktopProvenance({ pid: 906 }, "S-swap-lock");
		fsFaults.swapLockOnNextRename = sharedStoreLockPath();
		assert.equal(saveStoredOutline("S-swap-lock", makeOutline("l"), swapProv), true);
		assert.equal(JSON.parse(fs.readFileSync(sharedStoreLockPath(), "utf8")).token, "other");
		fs.unlinkSync(sharedStoreLockPath());

		assert.equal(matchesDesktopTargetRootIdentity({ domain: "windows:1", id: "hwnd:5" }, { windowId: 5 }), false);
	});
});
