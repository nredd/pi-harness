import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { beforeEach, describe, onTestFinished, test, vi } from "vitest";
import { parseLookResponse, restoreOutline, type SerializedOutline, serializeOutline } from "../src/outline.ts";
import { loadStoredOutline, outlineStoreDir, saveStoredOutline } from "../src/outline-store.ts";
import { applyOutputEnvelope, clearStoredOutputs, readStoredOutput } from "../src/output.ts";
import { currentPlatformBackend } from "../src/platform/index.ts";
import {
	type DeliveryProvenance,
	desktopScopeKey,
	matchesDesktopTargetRootIdentity,
	RevocationRegistry,
	revocation,
	StateRevokedError,
} from "../src/revocation.ts";
import {
	isValidRootIdentity,
	revocationLedgerPath,
	sharedStoreLockPath,
	storeRootDir,
} from "../src/revocation-ledger.ts";
import { desktopRoot, installFakeDesktop, lookPayload, wireButton, wireNode } from "./support/fake-desktop.mjs";
import { outlineNode, outlineOf } from "./support/outline-nodes.mjs";

const fsFaults = vi.hoisted(() => ({
	fsyncThrowAt: 0,
	writeThrowAt: 0,
	closeThrowAt: 0,
	unlinkThrowOnce: false,
	lstatThrowAt: 0,
	lstatThrowPath: "",
	lstatThrowValue: undefined as unknown,
	readThrowAt: 0,
	readThrowPath: "",
	readdirThrowOnce: false,
	reverseNextReaddir: false,
	openNonExistThrowOnce: false,
	openDirThrowOnce: false,
	linkNonExistThrowOnce: false,
	recoverRaceThrows: 0,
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
		closeSync: (...args: Parameters<typeof actual.closeSync>) => {
			if (fsFaults.closeThrowAt > 0) {
				fsFaults.closeThrowAt -= 1;
				if (fsFaults.closeThrowAt === 0) {
					actual.closeSync(...args);
					throw new Error("EIO close simulated");
				}
			}
			return actual.closeSync(...args);
		},
		unlinkSync: (...args: Parameters<typeof actual.unlinkSync>) => {
			if (fsFaults.unlinkThrowOnce) {
				fsFaults.unlinkThrowOnce = false;
				throw new Error("EPERM unlink simulated");
			}
			return actual.unlinkSync(...args);
		},
		lstatSync: (...args: Parameters<typeof actual.lstatSync>) => {
			if (fsFaults.lstatThrowPath && String(args[0]) === fsFaults.lstatThrowPath) {
				throw Object.assign(new Error("EACCES lstat simulated"), { code: "EACCES" });
			}
			if (fsFaults.lstatThrowAt > 0) {
				fsFaults.lstatThrowAt -= 1;
				if (fsFaults.lstatThrowAt === 0) {
					const err = fsFaults.lstatThrowValue;
					fsFaults.lstatThrowValue = undefined;
					throw err ?? Object.assign(new Error("EACCES lstat simulated"), { code: "EACCES" });
				}
			}
			return actual.lstatSync(...args);
		},
		readFileSync: (...args: Parameters<typeof actual.readFileSync>) => {
			if (fsFaults.readThrowPath && String(args[0]) === fsFaults.readThrowPath) {
				throw new Error("EIO read simulated");
			}
			if (fsFaults.readThrowAt > 0) {
				fsFaults.readThrowAt -= 1;
				if (fsFaults.readThrowAt === 0) {
					throw new Error("EIO read simulated");
				}
			}
			return actual.readFileSync(...args);
		},
		readdirSync: ((...args: Parameters<typeof actual.readdirSync>) => {
			if (fsFaults.readdirThrowOnce) {
				fsFaults.readdirThrowOnce = false;
				throw Object.assign(new Error("EACCES readdir simulated"), { code: "EACCES" });
			}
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
		linkSync: (...args: Parameters<typeof actual.linkSync>) => {
			if (fsFaults.seedLedgerOnFirstLock && String(args[1]).endsWith("store.lock")) {
				const content = fsFaults.seedLedgerOnFirstLock;
				fsFaults.seedLedgerOnFirstLock = "";
				const ledgerPath = path.join(path.dirname(String(args[1])), "revocation-ledger.json");
				actual.writeFileSync(ledgerPath, content, { mode: 0o600 });
			}
			if (fsFaults.recoverRaceThrows > 0 && String(args[1]).endsWith("store.lock.recover")) {
				fsFaults.recoverRaceThrows -= 1;
				throw Object.assign(new Error("EEXIST simulated"), { code: "EEXIST" });
			}
			if (fsFaults.linkNonExistThrowOnce && String(args[1]).endsWith("store.lock")) {
				fsFaults.linkNonExistThrowOnce = false;
				throw Object.assign(new Error("EPERM link simulated"), { code: "EPERM" });
			}
			return actual.linkSync(...args);
		},
		openSync: (...args: Parameters<typeof actual.openSync>) => {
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
const HOST_HASH = createHash("sha256").update(os.hostname()).digest("hex").slice(0, 32);

function resetFsFaults(): void {
	fsFaults.fsyncThrowAt = 0;
	fsFaults.writeThrowAt = 0;
	fsFaults.closeThrowAt = 0;
	fsFaults.unlinkThrowOnce = false;
	fsFaults.lstatThrowAt = 0;
	fsFaults.lstatThrowPath = "";
	fsFaults.lstatThrowValue = undefined;
	fsFaults.readThrowAt = 0;
	fsFaults.readThrowPath = "";
	fsFaults.readdirThrowOnce = false;
	fsFaults.reverseNextReaddir = false;
	fsFaults.openNonExistThrowOnce = false;
	fsFaults.openDirThrowOnce = false;
	fsFaults.linkNonExistThrowOnce = false;
	fsFaults.recoverRaceThrows = 0;
	fsFaults.seedLedgerOnFirstLock = "";
	fsFaults.swapLockOnNextRename = "";
}

function makeOutline(lookId: string, label = "Readable"): SerializedOutline {
	return serializeOutline(outlineOf(outlineNode("@e1", { wireRef: "w1", role: "AXWindow", title: label }), { lookId }));
}

function stateKey(stateId: string): string {
	return createHash("sha256").update(stateId).digest("hex").slice(0, 32);
}

function readLedgerRaw(): Record<string, unknown> {
	return JSON.parse(fs.readFileSync(revocationLedgerPath(), "utf8")) as Record<string, unknown>;
}

function withTimeoutClock<T>(fn: () => T): T {
	const spy = vi.spyOn(Date, "now");
	let clock = 1_000;
	spy.mockImplementation(() => {
		clock += 2_600;
		return clock;
	});
	try {
		return fn();
	} finally {
		spy.mockRestore();
	}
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
			resetFsFaults();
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

		assert.equal(revocation.isAllowed(staleProv), false);
		assert.equal(loadStoredOutline("S-stale"), undefined);
		assert.ok(loadStoredOutline("S-other"));

		const staleWriteScript = `
			import { saveStoredOutline, loadStoredOutline } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
			const p = JSON.parse(process.env.CU_WORKER_PAYLOAD);
			const saved = saveStoredOutline(p.stateId, p.outline, p.prov);
			console.log(JSON.stringify({ saved, loaded: loadStoredOutline(p.stateId) ?? null }));
		`;
		const staleAttempt = await spawnWorker(agentDir, staleWriteScript, {
			stateId: "S-stale-2",
			outline: makeOutline("l-stale-2", "STALE-SECRET"),
			prov: { ...staleProv, stateId: "S-stale-2" },
		});
		assert.equal(staleAttempt.code, 0, staleAttempt.stderr);
		assert.deepEqual(JSON.parse(staleAttempt.stdout), { saved: false, loaded: null });

		const postProv = revocation.currentDesktopProvenance({ pid: 101 }, "S-post");
		assert.equal(postProv.generation, 1);
		assert.equal(saveStoredOutline("S-post", makeOutline("l-post", "POST"), postProv), true);

		const restartScript = `
			import { loadStoredOutlineWithProvenance } from ${JSON.stringify(OUTLINE_STORE_MODULE)};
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
		);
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

	test("clean scoped expand_ui persists post-graft outline and refuses stale or malformed branch lookIds", async () => {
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

		await fake.bridge.shutdownComputerUseSession();
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: expanded.details },
			),
		);
		const restored = fake.bridge.testing.savedState(observed.stateId);
		assert.equal(restored?.value.kind, "desktop");
		assert.equal(restored.value.look.lookId, "post-graft");

		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: { ...(expanded.details as object), lookId: "newer-graft" } },
			),
		);
		assert.equal(fake.bridge.testing.savedState(observed.stateId), undefined);

		// A malformed newest expand_ui entry with valid stateId and missing/non-string lookId or details.tool refuses restore.
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: expanded.details },
				{ toolName: "expand_ui", details: { tool: "expand_ui", stateId: observed.stateId } },
			),
		);
		assert.equal(fake.bridge.testing.savedState(observed.stateId), undefined);
		fake.bridge.reconstructStateFromBranch(
			branchWith(
				{ toolName: "observe_ui", details: observed.result.details },
				{ toolName: "expand_ui", details: expanded.details },
				{ toolName: "expand_ui", details: { stateId: observed.stateId } },
			),
		);
		assert.equal(fake.bridge.testing.savedState(observed.stateId), undefined);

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

	test("captureCurrentTarget evaluates baseRevoked and recordLook against one ledger snapshot", async () => {
		const pid = 540;
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid })] });
		fake.frontmostPid = pid;
		const baseProv = revocation.currentDesktopProvenance({ pid }, "S-toctou");
		// Race a concurrent revocation directly after fetchLook returns, before recordLook runs.
		const origObserve = currentPlatformBackend.observe;
		vi.spyOn(currentPlatformBackend, "observe").mockImplementationOnce(async (req, opts) => {
			const res = await origObserve(req, opts);
			const revoked = await spawnWorker(
				agentDir,
				`
				import { revocation } from ${JSON.stringify(REVOCATION_MODULE)};
				revocation.recordProtection(${JSON.stringify(`desktop-pid:${pid}`)});
				console.log("ok");
				`,
			);
			assert.equal(revoked.code, 0, revoked.stderr);
			return res;
		});
		await assert.rejects(fake.observe(), StateRevokedError);
		assert.equal(revocation.isAllowed(baseProv), false);
		assert.equal(fs.existsSync(outlineStoreDir()), false);

		// Pure in-memory recordLook with priorProvenances also rejects without advancing or returning a generation.
		const mem = new RevocationRegistry();
		const memGen = mem.recordProtection("desktop-pid:541");
		assert.equal(memGen, 1);
		assert.throws(
			() =>
				mem.recordLook("desktop-pid:541", lookPayload({ lookId: "clean" }) as never, {
					priorProvenances: [mem.desktopProvenance("desktop-pid:541", 0)],
				}),
			StateRevokedError,
		);

		// Concurrent revocation arriving between recordLook's initial read and commitLedgerProtection lock
		// still commits the new protection increment and then throws StateRevokedError instead of returning gen 2.
		const raceDir = makeTestTempDir("cu-recordlook-race-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", raceDir);
		const preProv = revocation.currentDesktopProvenance({ pid: 542 }, "S-race");
		const initialLedger = readLedgerRaw();
		fsFaults.seedLedgerOnFirstLock = JSON.stringify({
			...initialLedger,
			nextGeneration: 1,
			maxDesktopRevoked: 1,
			revokedBefore: { "desktop-pid:542": 1 },
			maxDesktopPidRevoked: { "desktop-pid:542": 1 },
			rootDomainsByPid: {},
		});
		const protectedLook = parseLookResponse({
			...lookPayload({
				lookId: "race-prot",
				children: [wireNode("p", "AXTextField", "Password", { subrole: "AXSecureTextField" })],
			}),
		});
		assert.throws(
			() =>
				revocation.recordLook("desktop-pid:542", protectedLook, {
					allowNarrowing: true,
					priorProvenances: [preProv],
				}),
			StateRevokedError,
		);
		assert.equal(revocation.isAllowed(preProv), false);
		assert.equal(readLedgerRaw().nextGeneration, 2);
	});

	test("refuses legacy records, non-regular shadowing entries, non-canonical hwnd ids, and Windows mismatches", async () => {
		const pid = 600;
		const prov = revocation.currentDesktopProvenance({ pid }, "S-legacy");
		const dir = outlineStoreDir();
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		const legacyName = `0000000000000010-000000-${stateKey("S-legacy")}.json`;
		fs.writeFileSync(path.join(dir, legacyName), JSON.stringify({ stateId: "S-legacy", outline: makeOutline("l") }));
		assert.equal(loadStoredOutline("S-legacy"), undefined);

		// Newer corrupt copy and newer symlink/directory shadowing an older valid copy must fail closed.
		assert.equal(saveStoredOutline("S-dup-corrupt", makeOutline("valid"), { ...prov, stateId: "S-dup-corrupt" }), true);
		fs.writeFileSync(path.join(dir, `8000000000000000-000000-${stateKey("S-dup-corrupt")}.json`), "{truncated");
		assert.equal(loadStoredOutline("S-dup-corrupt"), undefined);

		assert.equal(saveStoredOutline("S-shadow", makeOutline("valid"), { ...prov, stateId: "S-shadow" }), true);
		const shadowDirPath = path.join(dir, `8000000000000001-000000-${stateKey("S-shadow")}.json`);
		fs.mkdirSync(shadowDirPath);
		assert.equal(loadStoredOutline("S-shadow"), undefined);
		assert.equal(
			saveStoredOutline("S-shadow", makeOutline("next"), { ...prov, stateId: "S-shadow" }, { expectedLookId: "valid" }),
			false,
		);
		assert.equal(saveStoredOutline("S-shadow", makeOutline("next"), { ...prov, stateId: "S-shadow" }), false);
		fs.rmdirSync(shadowDirPath);

		// Orphan temp files and directories matching entry names are ignored.
		fs.writeFileSync(path.join(dir, `.${legacyName}.9999.tmp`), JSON.stringify({ version: 1 }));
		fs.mkdirSync(path.join(dir, `8000000000000002-000000-${stateKey("S-dir")}.json`));
		assert.equal(loadStoredOutline("S-dir"), undefined);

		// Stamp at 9999999999999999 keeps 16-digit width; seq 999999 overflows cleanly without writing.
		const highStampDir = makeTestTempDir("cu-high-stamp-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", highStampDir);
		const highProv = revocation.currentDesktopProvenance({ pid: 605 }, "S-high");
		fs.mkdirSync(outlineStoreDir(), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(outlineStoreDir(), `9999999999999999-000000-${stateKey("other")}.json`), "{bad");
		assert.equal(saveStoredOutline("S-high", makeOutline("look-high"), highProv), true);
		assert.equal(loadStoredOutline("S-high")?.lookId, "look-high");
		fs.writeFileSync(path.join(outlineStoreDir(), `9999999999999999-999999-${stateKey("cap")}.json`), "{}");
		assert.equal(
			saveStoredOutline("S-overflow", makeOutline("overflow"), { ...highProv, stateId: "S-overflow" }),
			false,
		);
		assert.equal(
			fs.readdirSync(outlineStoreDir()).some((name) => name.includes("-1000000-")),
			false,
		);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

		const ledgerId = readLedgerRaw().ledgerId as string;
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

		// Non-canonical Windows hwnd: ids are refused everywhere.
		const winRefA = `@w${((1n << 32n) | 1n).toString()}`;
		const winRefBadNonce = `@w${((0n << 32n) | 1n).toString()}`;
		for (const badHwnd of [
			"hwnd:0x2bd",
			"hwnd:0701",
			"hwnd:+701",
			"hwnd:701.0",
			"hwnd:7.01e2",
			"hwnd: 701",
			"hwnd:0",
			"hwnd:99999999999999999",
		]) {
			assert.equal(isValidRootIdentity({ domain: "windows:1", id: badHwnd }), false);
			assert.equal(
				matchesDesktopTargetRootIdentity(
					{ domain: "windows:1", id: badHwnd },
					{ windowId: 701, nativeWindowRef: winRefA },
				),
				false,
			);
			fs.writeFileSync(
				badPath,
				JSON.stringify({
					version: 1,
					ledgerId,
					stateId: "S-bad",
					provenance: {
						kind: "desktop",
						scopeKey: "desktop-pid:610",
						generation: 0,
						stateId: "S-bad",
						ledgerId,
						rootIdentity: { domain: "windows:1", id: badHwnd },
					},
					outline: makeOutline("l"),
				}),
			);
			assert.equal(loadStoredOutline("S-bad"), undefined);
		}
		assert.equal(matchesDesktopTargetRootIdentity(undefined, {}), true);
		assert.equal(
			matchesDesktopTargetRootIdentity({ domain: "other:1", id: "hwnd:5" }, { windowId: 5, nativeWindowRef: winRefA }),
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
		assert.equal(matchesDesktopTargetRootIdentity({ domain: "windows:1", id: "hwnd:5" }, { windowId: 5 }), false);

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

	test("corrupt, missing-with-outlines, symlinked, replaced, and rolled-back ledgers fail closed", () => {
		const validProv = revocation.currentDesktopProvenance({ pid: 701 }, "S-ok");
		assert.equal(saveStoredOutline("S-ok", makeOutline("l1"), validProv), true);
		const originalText = fs.readFileSync(revocationLedgerPath(), "utf8");
		const parsed = JSON.parse(originalText) as Record<string, unknown>;

		// Unbound provenance (ledgerId omitted) is rejected whenever a durable ledger is active.
		assert.equal(revocation.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:701", generation: 0 }), false);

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
			JSON.stringify({
				...parsed,
				nextGeneration: 1,
				maxDesktopRevoked: 1,
				maxDesktopPidRevoked: { "desktop-pid:1": 1 },
				rootDomainsByPid: { "desktop-pid:1": { "windows:1": { max: 1, roots: { "hwnd:0x1": 1 } } } },
			}),
		];
		for (const variant of corruptVariants) {
			fs.writeFileSync(revocationLedgerPath(), variant);
			assert.equal(revocation.isAllowed(validProv), false);
			assert.equal(loadStoredOutline("S-ok"), undefined);
			assert.equal(saveStoredOutline("S-ok2", makeOutline("l2"), { ...validProv, stateId: "S-ok2" }), false);
		}
		fs.writeFileSync(revocationLedgerPath(), "{corrupt");
		assert.throws(() => revocation.desktopProvenance("desktop-pid:701", 0), StateRevokedError);
		assert.throws(() => revocation.browserProvenance("cdp:tab"), StateRevokedError);
		assert.throws(() => revocation.unscopedProvenance(), StateRevokedError);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 701 }), StateRevokedError);
		assert.equal(fs.readFileSync(revocationLedgerPath(), "utf8"), "{corrupt");

		fs.writeFileSync(revocationLedgerPath(), originalText);
		assert.ok(loadStoredOutline("S-ok"));
		const gen1 = revocation.recordProtection("desktop-pid:701");
		assert.equal(gen1, 1);
		const g1Text = JSON.stringify(readLedgerRaw());
		const g1Obj = JSON.parse(g1Text) as Record<string, unknown>;
		fs.writeFileSync(revocationLedgerPath(), originalText);
		assert.equal(revocation.isAllowed(validProv), false);
		assert.equal(loadStoredOutline("S-ok"), undefined);
		for (const rolledBack of [
			{ ...g1Obj, maxDesktopRevoked: 0, revokedBefore: {}, maxDesktopPidRevoked: {} },
			{ ...g1Obj, revokedBefore: {} },
			{ ...g1Obj, nextGeneration: 2, maxDesktopRevoked: 2, maxDesktopPidRevoked: {}, revokedBefore: {} },
		]) {
			fs.writeFileSync(revocationLedgerPath(), JSON.stringify(rolledBack));
			assert.equal(revocation.isAllowed(validProv), false);
		}
		fs.writeFileSync(revocationLedgerPath(), g1Text);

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

		const domainDir = makeTestTempDir("cu-domain-rollback-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", domainDir);
		const rootA = { domain: "windows:1", id: "hwnd:1" };
		const rootB = { domain: "windows:1", id: "hwnd:2" };
		assert.equal(revocation.recordProtection("desktop-pid:702", rootA), 1);
		const staleDomainProv = revocation.desktopProvenance("desktop-pid:702", 1, undefined, rootA);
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
			assert.equal(revocation.isAllowed(staleDomainProv), false);
			assert.throws(() => revocation.desktopProvenance("desktop-pid:702", 1, undefined, rootA), StateRevokedError);
		}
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

		// Symlinked storeRootDir pointing at a VALID ledger must be rejected by every read/build path.
		const symValidDir = makeTestTempDir("cu-sym-valid-root-", onTestFinished);
		const validTarget = makeTestTempDir("cu-sym-valid-target-", onTestFinished);
		const targetStore = path.join(validTarget, "cache", "pi-computer-use");
		fs.mkdirSync(targetStore, { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(targetStore, "revocation-ledger.json"), originalText);
		fs.mkdirSync(path.join(symValidDir, "cache"), { recursive: true });
		fs.symlinkSync(targetStore, path.join(symValidDir, "cache", "pi-computer-use"));
		vi.stubEnv("PI_CODING_AGENT_DIR", symValidDir);
		assert.equal(revocation.isAllowed(validProv), false);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 701 }), StateRevokedError);
		assert.throws(() => revocation.desktopProvenance("desktop-pid:701", 0), StateRevokedError);
		assert.throws(() => revocation.browserProvenance("cdp:tab"), StateRevokedError);
		assert.throws(() => revocation.unscopedProvenance(), StateRevokedError);
		assert.equal(loadStoredOutline("S-ok"), undefined);

		// Symlinked ledger file fails closed.
		const symLedgerDir = makeTestTempDir("cu-sym-ledger-", onTestFinished);
		const outsideLedger = path.join(symLedgerDir, "outside.json");
		fs.writeFileSync(outsideLedger, originalText);
		vi.stubEnv("PI_CODING_AGENT_DIR", symLedgerDir);
		fs.mkdirSync(storeRootDir(), { recursive: true, mode: 0o700 });
		fs.symlinkSync(outsideLedger, revocationLedgerPath());
		assert.equal(revocation.isAllowed(validProv), false);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);

		// Missing ledger with only non-outline files stays absent; unreadable or symlinked outlines/ fails closed.
		const missingDir = makeTestTempDir("cu-missing-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", missingDir);
		fs.mkdirSync(outlineStoreDir(), { recursive: true, mode: 0o700 });
		fs.writeFileSync(path.join(outlineStoreDir(), "notes.txt"), "unrelated");
		assert.equal(revocation.isAllowed({ kind: "browser", scopeKey: "cdp:empty", generation: 0 }), true);
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
		fsFaults.readdirThrowOnce = true;
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);
		assert.equal(fs.existsSync(revocationLedgerPath()), false);
		fs.symlinkSync(outsideLedger, path.join(outlineStoreDir(), `0000000000000001-000000-${stateKey("sym")}.json`));
		assert.equal(loadStoredOutline("sym"), undefined);
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);
		assert.equal(fs.existsSync(revocationLedgerPath()), false);

		// Symlinked outlines/ directory fails closed on missing-ledger check, saveStoredOutline, and loadStoredOutline.
		const symOutlinesDir = makeTestTempDir("cu-sym-outlines-", onTestFinished);
		const realOutlines = makeTestTempDir("cu-real-outlines-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", symOutlinesDir);
		fs.mkdirSync(storeRootDir(), { recursive: true, mode: 0o700 });
		fs.symlinkSync(realOutlines, outlineStoreDir());
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 1 }), StateRevokedError);
		fs.writeFileSync(revocationLedgerPath(), originalText);
		assert.equal(saveStoredOutline("S-ok", makeOutline("l"), validProv), false);
		assert.equal(loadStoredOutline("S-ok"), undefined);

		// Deleted ledger after initialization in the same process fails closed.
		const deletedDir = makeTestTempDir("cu-deleted-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", deletedDir);
		const delProv = revocation.currentDesktopProvenance({ pid: 2 }, "S-del");
		assert.equal(saveStoredOutline("S-del", makeOutline("l"), delProv), true);
		fs.unlinkSync(revocationLedgerPath());
		assert.equal(revocation.isAllowed(delProv), false);
		assert.equal(loadStoredOutline("S-del"), undefined);
		assert.equal(saveStoredOutline("S-del", makeOutline("l"), delProv), false);
		// Deleting the entire store root after initialization still fails closed.
		fs.rmSync(storeRootDir(), { recursive: true, force: true });
		assert.equal(revocation.isAllowed(delProv), false);
	});

	test("deleted-and-recreated ledger rejects old outline files with a different ledgerId", async () => {
		const oldProv = revocation.currentDesktopProvenance({ pid: 720 }, "S-old-ledger");
		assert.equal(saveStoredOutline("S-old-ledger", makeOutline("l1"), oldProv), true);
		const [firstFile] = fs.readdirSync(outlineStoreDir());
		assert.ok(firstFile);
		const savedFile = path.join(outlineStoreDir(), firstFile);
		const savedBytes = fs.readFileSync(savedFile);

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

	test("recordProtection failure on corrupt ledger, lock timeout, or write error purges outputs and taints store", () => {
		const makePage = (prov: DeliveryProvenance) => {
			const env = applyOutputEnvelope(
				"observe_ui",
				{ content: [{ type: "text", text: "x".repeat(60 * 1024) }], details: {} },
				prov,
			);
			const match = /read_text\(\{ ref: "(@o\d+)"/.exec((env.content[0] as { text: string }).text);
			assert.ok(match?.[1]);
			return match[1];
		};

		const prov = revocation.currentDesktopProvenance({ pid: 750 });
		const ref = makePage(prov);
		assert.ok(readStoredOutput(ref, 0));
		fs.writeFileSync(revocationLedgerPath(), "{broken");
		assert.throws(() => revocation.recordProtection("desktop-pid:750"), StateRevokedError);
		assert.equal(readStoredOutput(ref, 0), undefined);
		assert.equal(revocation.isAllowed(prov), false);
		assert.equal(fs.readFileSync(revocationLedgerPath(), "utf8"), "{broken");

		// Lock timeout during commitProtection still purges listeners, taints the dir, and throws StateRevokedError.
		const lockDir = makeTestTempDir("cu-revoke-lock-timeout-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", lockDir);
		const lockProv = revocation.currentDesktopProvenance({ pid: 751 });
		const lockRef = makePage(lockProv);
		fs.writeFileSync(
			sharedStoreLockPath(),
			JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token: "live", createdAt: 1 }),
			{ mode: 0o600 },
		);
		withTimeoutClock(() => {
			assert.throws(() => revocation.recordProtection("desktop-pid:751"), StateRevokedError);
		});
		assert.equal(readStoredOutput(lockRef, 0), undefined);
		assert.equal(revocation.isAllowed(lockProv), false);

		// Write error during commitProtection still purges listeners, taints the dir, and throws StateRevokedError.
		const writeDir = makeTestTempDir("cu-revoke-write-err-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", writeDir);
		const writeProv = revocation.currentDesktopProvenance({ pid: 752 });
		const writeRef = makePage(writeProv);
		fsFaults.writeThrowAt = 2;
		assert.throws(() => revocation.recordProtection("desktop-pid:752"), StateRevokedError);
		assert.equal(readStoredOutput(writeRef, 0), undefined);
		assert.equal(revocation.isAllowed(writeProv), false);

		// Safe-integer overflow during commitProtection fails closed and taints the dir instead of persisting NaN/unsafe int.
		const overflowDir = makeTestTempDir("cu-revoke-overflow-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", overflowDir);
		const overflowProv = revocation.currentDesktopProvenance({ pid: 753 });
		fs.writeFileSync(
			revocationLedgerPath(),
			JSON.stringify({
				...readLedgerRaw(),
				nextGeneration: Number.MAX_SAFE_INTEGER,
			}),
		);
		assert.throws(() => revocation.recordProtection("desktop-pid:753"), StateRevokedError);
		assert.equal(revocation.isAllowed(overflowProv), false);
	});

	test("dead-owner lock is reclaimed cleanly while unparseable, foreign-host, and live-owner locks fail closed", () => {
		const prov = revocation.currentDesktopProvenance({ pid: 800 }, "S-lock");
		const lockPath = sharedStoreLockPath();
		fs.writeFileSync(
			lockPath,
			JSON.stringify({ pid: 999_999, hostHash: HOST_HASH, token: "dead-token", createdAt: 1 }),
			{
				mode: 0o600,
			},
		);
		assert.equal(saveStoredOutline("S-lock", makeOutline("reclaimed"), prov), true);
		assert.equal(fs.existsSync(lockPath), false);
		assert.equal(loadStoredOutline("S-lock")?.lookId, "reclaimed");

		for (const content of [
			"{partial",
			JSON.stringify({ pid: 999_999, hostHash: "other-host", token: "tok", createdAt: 1 }),
			JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token: "live", createdAt: 1 }),
			"[]",
			JSON.stringify({ pid: 0, hostHash: HOST_HASH, token: "t", createdAt: 1 }),
			JSON.stringify({ pid: 999_999, hostHash: "", token: "t", createdAt: 1 }),
			JSON.stringify({ pid: 999_999, hostHash: HOST_HASH, token: "t", createdAt: -1 }),
		]) {
			const dir = makeTestTempDir("cu-lock-case-", onTestFinished);
			vi.stubEnv("PI_CODING_AGENT_DIR", dir);
			const p = revocation.currentDesktopProvenance({ pid: 801 }, "S-blocked");
			fs.writeFileSync(sharedStoreLockPath(), content, { mode: 0o600 });
			withTimeoutClock(() => {
				assert.equal(saveStoredOutline("S-blocked", makeOutline("blocked"), p), false);
			});
			assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		}
	});

	test("finalizeDelivery fails closed without populating savedStates on save or envelope refusal", async () => {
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
			/Could not commit outline 'S-refused-commit'/,
		);
		assert.equal(fake.bridge.testing.savedState("S-refused-commit"), undefined);
		assert.equal(loadStoredOutline("S-refused-commit"), undefined);

		// If a revocation races between saveStoredOutline and applyOutputEnvelope, savedStates stays clean.
		const raceProv = revocation.currentDesktopProvenance({ pid: 850 }, "S-envelope-race");
		const raceOp = { ...op, currentCapture: { ...op.currentCapture, stateId: "S-envelope-race" } };
		const origAssert = revocation.assertAllowed.bind(revocation);
		const spy = vi.spyOn(revocation, "assertAllowed").mockImplementationOnce(() => {
			throw new StateRevokedError();
		});
		try {
			assert.throws(
				() =>
					fake.bridge.testing.finalizeDelivery(
						"observe_ui",
						{ content: [{ type: "text", text: "x" }], details: {} },
						{
							provenances: [raceProv],
							desktopCommit: {
								state: raceOp,
								stateId: "S-envelope-race",
								resourceKey: "desktop-pid:850",
								epoch: 0,
								provenance: raceProv,
								previousProvenances: [],
								saveOutline: true,
							},
						},
					),
				StateRevokedError,
			);
		} finally {
			spy.mockImplementation(origAssert);
			spy.mockRestore();
		}
		assert.equal(fake.bridge.testing.savedState("S-envelope-race"), undefined);
	});

	test("fault injection and closeSync error paths fail closed cleanly across fsync, lock, stat, read, and expectedLookId", () => {
		const virginReg = new RevocationRegistry();
		assert.equal(virginReg.desktopProvenance("desktop-pid:1", 0).ledgerId, undefined);
		assert.equal(virginReg.currentDesktopProvenance({ pid: 1 }).ledgerId, undefined);
		assert.throws(() => revocation.desktopProvenance("desktop-pid:1", 0, undefined, undefined, ""), TypeError);
		assert.equal(
			revocation.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 0, ledgerId: "" }),
			false,
		);
		assert.equal(
			revocation.isAllowed({ kind: "desktop", scopeKey: "desktop-pid:1", generation: 0, ledgerId: "absent-id" }),
			false,
		);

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
				{ expectedLookId: "look-0" },
			),
			true,
		);
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "wrong-look" }), false);
		const edgeFileName = fs.readdirSync(outlineStoreDir()).find((name) => name.endsWith(`-${stateKey("S-edge")}.json`));
		assert.ok(edgeFileName);
		const outlineFile = path.join(outlineStoreDir(), edgeFileName);
		const savedText = fs.readFileSync(outlineFile, "utf8");
		fsFaults.readThrowAt = 2;
		assert.equal(loadStoredOutline("S-edge"), undefined);
		fsFaults.readThrowAt = 2;
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "look-1" }), false);
		fs.writeFileSync(outlineFile, "{corrupt");
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov, { expectedLookId: "look-1" }), false);
		fs.writeFileSync(outlineFile, savedText);
		fsFaults.reverseNextReaddir = true;
		assert.equal(loadStoredOutline("S-edge")?.lookId, "look-1");

		// closeSync throwing on directory fd after renameSync must still report success.
		fsFaults.closeThrowAt = 3;
		assert.equal(saveStoredOutline("S-close-dir", makeOutline("look-c"), { ...prov, stateId: "S-close-dir" }), true);
		// closeSync throwing on tmp fd cleans up and returns false.
		fsFaults.closeThrowAt = 2;
		assert.equal(saveStoredOutline("S-close-tmp", makeOutline("look-c"), { ...prov, stateId: "S-close-tmp" }), false);

		revocation.recordProtection("desktop-pid:900");
		assert.equal(loadStoredOutline("S-edge"), undefined);
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov), false);
		assert.equal(
			saveStoredOutline("S-edge", makeOutline("look-2"), revocation.currentDesktopProvenance({ pid: 900 }, "S-edge")),
			true,
		);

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
		fsFaults.lstatThrowAt = 1;
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.lstatThrowAt = 1;
		fsFaults.lstatThrowValue = "plain-error";
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.lstatThrowAt = 1;
		fsFaults.lstatThrowValue = { code: 42 };
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.lstatThrowAt = 2;
		assert.equal(revocation.isAllowed(prov901), false);
		const prov900Fresh = revocation.currentDesktopProvenance({ pid: 900 }, "S-edge");
		fsFaults.readdirThrowOnce = true;
		assert.equal(loadStoredOutline("S-edge"), undefined);
		assert.equal(fsFaults.readdirThrowOnce, false);
		fsFaults.readdirThrowOnce = true;
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov900Fresh, { expectedLookId: "look-1" }), false);
		assert.equal(fsFaults.readdirThrowOnce, false);
		fsFaults.readdirThrowOnce = true;
		assert.equal(saveStoredOutline("S-edge", makeOutline("look-2"), prov900Fresh), false);
		assert.equal(fsFaults.readdirThrowOnce, false);
		fsFaults.readThrowAt = 1;
		assert.equal(revocation.isAllowed(prov901), false);
		fsFaults.unlinkThrowOnce = true;
		assert.equal(
			saveStoredOutline("S-edge3", makeOutline("l"), revocation.currentDesktopProvenance({ pid: 901 }, "S-edge3")),
			true,
		);

		// closeSync throwing right after creating store.lock must unlink store.lock instead of wedging the store.
		const lockCloseDir = makeTestTempDir("cu-lock-close-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", lockCloseDir);
		const lockCloseProv = revocation.currentDesktopProvenance({ pid: 901 }, "S-lock-close");
		fsFaults.closeThrowAt = 1;
		assert.equal(saveStoredOutline("S-lock-close", makeOutline("l"), lockCloseProv), false);
		assert.equal(fs.existsSync(sharedStoreLockPath()), false);
		assert.equal(saveStoredOutline("S-lock-close", makeOutline("l"), lockCloseProv), true);

		// Pre-existing recover lock and symlinked store.lock are never stolen; load and ensureLedger fail closed.
		const uninitLockDir = makeTestTempDir("cu-ensure-lock-timeout-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", uninitLockDir);
		fs.mkdirSync(storeRootDir(), { recursive: true, mode: 0o700 });
		fs.writeFileSync(
			sharedStoreLockPath(),
			JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token: "live", createdAt: 1 }),
			{ mode: 0o600 },
		);
		withTimeoutClock(() => {
			assert.throws(() => revocation.currentDesktopProvenance({ pid: 902 }), StateRevokedError);
		});
		const recoverDir = makeTestTempDir("cu-recover-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", recoverDir);
		const recoverProv = revocation.currentDesktopProvenance({ pid: 902 }, "S-rec");
		fs.writeFileSync(sharedStoreLockPath(), "{}", { mode: 0o600 });
		fs.writeFileSync(path.join(storeRootDir(), "store.lock.recover"), "", { mode: 0o600 });
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
			assert.equal(loadStoredOutline("S-rec"), undefined);
		});
		fs.unlinkSync(path.join(storeRootDir(), "store.lock.recover"));
		fs.unlinkSync(sharedStoreLockPath());
		fs.symlinkSync(path.join(recoverDir, "nope"), sharedStoreLockPath());
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
		});

		// closeSync throwing on recover temp file aborts reclaim without leaving store.lock.recover behind;
		// the next attempt reclaims cleanly.
		fs.unlinkSync(sharedStoreLockPath());
		fs.writeFileSync(
			sharedStoreLockPath(),
			JSON.stringify({ pid: 999_999, hostHash: HOST_HASH, token: "d", createdAt: 1 }),
		);
		fsFaults.closeThrowAt = 1;
		assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), false);
		assert.equal(fs.existsSync(path.join(storeRootDir(), "store.lock.recover")), false);
		assert.equal(saveStoredOutline("S-rec", makeOutline("l"), recoverProv), true);
		assert.equal(fs.existsSync(path.join(storeRootDir(), "store.lock.recover")), false);

		// Dead-owner store.lock.recover is reclaimed on retry (false branch) and bails out if a racer wins (true branch).
		const deadRecDir = makeTestTempDir("cu-dead-recover-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", deadRecDir);
		const deadRecProv = revocation.currentDesktopProvenance({ pid: 903 }, "S-dead-rec");
		const deadOwner = JSON.stringify({ pid: 999_999, hostHash: HOST_HASH, token: "dead-rec", createdAt: 1 });
		fs.writeFileSync(sharedStoreLockPath(), deadOwner, { mode: 0o600 });
		fs.writeFileSync(path.join(storeRootDir(), "store.lock.recover"), deadOwner, { mode: 0o600 });
		fsFaults.recoverRaceThrows = 2;
		assert.equal(saveStoredOutline("S-dead-rec", makeOutline("l"), deadRecProv), true);
		assert.equal(fs.existsSync(path.join(storeRootDir(), "store.lock.recover")), false);
		fs.writeFileSync(sharedStoreLockPath(), deadOwner, { mode: 0o600 });
		fs.writeFileSync(path.join(storeRootDir(), "store.lock.recover"), deadOwner, { mode: 0o600 });
		fsFaults.recoverRaceThrows = 1;
		assert.equal(saveStoredOutline("S-dead-rec", makeOutline("l2"), deadRecProv), true);
		assert.equal(fs.existsSync(path.join(storeRootDir(), "store.lock.recover")), false);
		fs.writeFileSync(sharedStoreLockPath(), deadOwner, { mode: 0o600 });
		fsFaults.readThrowPath = sharedStoreLockPath();
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-dead-rec", makeOutline("l3"), deadRecProv), false);
		});
		assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		fsFaults.readThrowPath = "";
		fs.unlinkSync(sharedStoreLockPath());

		// Same-host stale store.lock with a live PID (PID reuse) is reclaimed after STALE_LOCK_MS,
		// whereas a stale foreign-host lock is never stolen and linkSync errors clean up temp files.
		const staleDir = makeTestTempDir("cu-stale-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", staleDir);
		const staleProv = revocation.currentDesktopProvenance({ pid: 904 }, "S-stale");
		const staleDate = new Date(Date.now() - 120_000);
		fs.writeFileSync(
			sharedStoreLockPath(),
			JSON.stringify({ pid: process.pid, hostHash: HOST_HASH, token: "reused", createdAt: 1 }),
			{ mode: 0o600 },
		);
		fs.utimesSync(sharedStoreLockPath(), staleDate, staleDate);
		assert.equal(saveStoredOutline("S-stale", makeOutline("l"), staleProv), true);
		fs.writeFileSync(
			sharedStoreLockPath(),
			JSON.stringify({ pid: 999_999, hostHash: "foreign", token: "foreign", createdAt: 1 }),
			{ mode: 0o600 },
		);
		fs.utimesSync(sharedStoreLockPath(), staleDate, staleDate);
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-stale", makeOutline("l"), staleProv), false);
		});
		fs.unlinkSync(sharedStoreLockPath());
		fsFaults.linkNonExistThrowOnce = true;
		assert.equal(saveStoredOutline("S-stale", makeOutline("l"), staleProv), false);
		assert.equal(fs.readdirSync(storeRootDir()).filter((name) => name.endsWith(".tmp")).length, 0);
		fsFaults.lstatThrowPath = sharedStoreLockPath();
		fs.writeFileSync(sharedStoreLockPath(), deadOwner, { mode: 0o600 });
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-stale", makeOutline("l"), staleProv), false);
		});
		assert.equal(fs.existsSync(sharedStoreLockPath()), true);
		fsFaults.lstatThrowPath = "";
		fs.unlinkSync(sharedStoreLockPath());
		fs.symlinkSync(path.join(staleDir, "nope"), path.join(storeRootDir(), "store.lock.recover"));
		fs.writeFileSync(sharedStoreLockPath(), deadOwner, { mode: 0o600 });
		withTimeoutClock(() => {
			assert.equal(saveStoredOutline("S-stale", makeOutline("l"), staleProv), false);
		});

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

		const badSeedDir = makeTestTempDir("cu-bad-seed-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", badSeedDir);
		fsFaults.seedLedgerOnFirstLock = "{corrupt";
		assert.throws(() => revocation.currentDesktopProvenance({ pid: 905 }, "S-bad-seed"), StateRevokedError);

		const swapDir = makeTestTempDir("cu-swap-lock-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", swapDir);
		const swapProv = revocation.currentDesktopProvenance({ pid: 906 }, "S-swap-lock");
		fsFaults.swapLockOnNextRename = sharedStoreLockPath();
		assert.equal(saveStoredOutline("S-swap-lock", makeOutline("l"), swapProv), true);
		assert.equal(JSON.parse(fs.readFileSync(sharedStoreLockPath(), "utf8")).token, "other");
		fs.unlinkSync(sharedStoreLockPath());
	});

	test("reconstructStateFromBranch tolerates expand_ui toolResult entries with null or undefined details", async () => {
		const pid = 910;
		const fake = await installFakeDesktop(onTestFinished, { roots: [desktopRoot({ pid })] });
		fake.frontmostPid = pid;
		const validState = await fake.observe();
		const branch = [
			{ type: "message", message: { role: "toolResult", toolName: "expand_ui", details: undefined } },
			{ type: "message", message: { role: "toolResult", toolName: "expand_ui", details: null } },
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "observe_ui",
					details: JSON.parse(JSON.stringify(validState.result.details)),
				},
			},
		];
		await fake.bridge.shutdownComputerUseSession();
		fake.bridge.reconstructStateFromBranch({
			...fake.ctx,
			sessionManager: { getBranch: () => branch },
		} as unknown as ExtensionContext);
		assert.ok(fake.bridge.testing.savedState(validState.stateId));
	});

	test("verified-nodeIdentity protected look skips storeSnapshots when priorRevoked is true under lock", () => {
		const dir = makeTestTempDir("cu-prior-revoked-snap-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		const scope = "desktop-pid:920" as const;
		const rootId = {
			source: "macos-ax-element" as const,
			epoch: "ep1",
			rootInstance: "root-920",
			token: "root",
			verified: true as const,
		};
		const pwdNode = (token: string) =>
			wireNode("p", "AXSecureTextField", "Password", {
				rect: { x: 10, y: 10, w: 100, h: 24 },
				nodeIdentity: { ...rootId, token },
			});
		const preProv = revocation.currentDesktopProvenance({ pid: 920 }, "S-pre");
		const initialLedger = readLedgerRaw();
		fsFaults.seedLedgerOnFirstLock = JSON.stringify({
			...initialLedger,
			nextGeneration: 1,
			maxDesktopRevoked: 1,
			revokedBefore: { [scope]: 1 },
			maxDesktopPidRevoked: { [scope]: 1 },
			rootDomainsByPid: {},
		});
		const firstLook = parseLookResponse({
			...lookPayload({ lookId: "pr-1", image: false }),
			outline: wireNode("root", "AXWindow", "Main", {
				rect: { x: 0, y: 0, w: 400, h: 300 },
				nodeIdentity: rootId,
				children: [pwdNode("tok-920")],
			}),
		});
		assert.throws(
			() =>
				revocation.recordLook(scope, firstLook, {
					allowNarrowing: true,
					priorProvenances: [preProv],
				}),
			StateRevokedError,
		);
		// Because storeSnapshots was skipped when priorRevoked was true, the matching follow-up look must still revoke.
		const followUp = revocation.recordLook(scope, firstLook, { allowNarrowing: true });
		assert.equal(followUp.revoked, true);
		assert.equal(followUp.narrowed, false);
	});

	test("browser snapshots bind to the durable ledger so sibling protected tabs keep unrelated clean tabs allowed", () => {
		const dir = makeTestTempDir("cu-browser-ledger-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", dir);
		const cleanTab = {
			contextId: "browser:tab-1",
			snapshotId: "snap-1",
			targetId: "tab-1",
			url: "https://example.test/a",
			title: "A",
			capturedAt: 1,
			text: "hello",
			targets: [],
			outline: makeOutline("l-a", "A"),
			diagnostics: { cdp: "connected" as const, targetCount: 1 },
		};
		const protTab = {
			contextId: "browser:tab-2",
			snapshotId: "snap-2",
			targetId: "tab-2",
			url: "https://example.test/b",
			title: "B",
			capturedAt: 2,
			text: "[protected]",
			targets: [],
			protected: true as const,
			outline: makeOutline("l-b", "B"),
			diagnostics: { cdp: "connected" as const, targetCount: 1 },
		};
		const rec1 = revocation.recordBrowserSnapshot("cdp:tab-1", cleanTab);
		assert.ok(rec1.ledgerId);
		const prov1 = revocation.browserProvenance("cdp:tab-1", cleanTab.snapshotId, rec1.generation, rec1.ledgerId);
		assert.equal(prov1.ledgerId, rec1.ledgerId);
		const rec2 = revocation.recordBrowserSnapshot("cdp:tab-2", protTab);
		assert.equal(rec2.revoked, true);
		assert.equal(rec2.ledgerId, rec1.ledgerId);
		assert.equal(revocation.isAllowed(prov1), true);
		// Passing explicit generation + ledgerId skips ledger creation read cleanly.
		assert.deepEqual(revocation.browserProvenance("cdp:tab-1", "s-explicit", rec1.generation, rec1.ledgerId), {
			kind: "browser",
			scopeKey: "cdp:tab-1",
			generation: rec1.generation,
			stateId: "s-explicit",
			ledgerId: rec1.ledgerId,
		});
		assert.throws(() => revocation.browserProvenance("cdp:tab-1", undefined, 0, "  "), TypeError);

		// Concurrent revocation arriving before recordBrowserSnapshot reads the ledger (clean) or acquires
		// store.lock (protected) fails closed with StateRevokedError instead of returning a post-revocation generation.
		const raceDir = makeTestTempDir("cu-browser-race-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", raceDir);
		const preBrowser = revocation.browserProvenance("cdp:tab-race", "snap-0");
		const initialLedger = readLedgerRaw();
		const externalRevoked = JSON.stringify({
			...initialLedger,
			nextGeneration: 1,
			maxDesktopRevoked: 0,
			revokedBefore: { "cdp:tab-race": 1 },
			maxDesktopPidRevoked: {},
			rootDomainsByPid: {},
		});
		fs.writeFileSync(revocationLedgerPath(), externalRevoked);
		assert.throws(
			() => revocation.recordBrowserSnapshot("cdp:tab-race", { ...cleanTab, targetId: "tab-race" }, [preBrowser]),
			StateRevokedError,
		);
		const protRaceDir = makeTestTempDir("cu-browser-prot-race-", onTestFinished);
		vi.stubEnv("PI_CODING_AGENT_DIR", protRaceDir);
		const preProtBrowser = revocation.browserProvenance("cdp:tab-race", "snap-0");
		const initialProtLedger = readLedgerRaw();
		fsFaults.seedLedgerOnFirstLock = JSON.stringify({
			...initialProtLedger,
			nextGeneration: 1,
			maxDesktopRevoked: 0,
			revokedBefore: { "cdp:tab-race": 1 },
			maxDesktopPidRevoked: {},
			rootDomainsByPid: {},
		});
		assert.throws(
			() => revocation.recordBrowserSnapshot("cdp:tab-race", { ...protTab, targetId: "tab-race" }, [preProtBrowser]),
			StateRevokedError,
		);
		assert.equal(readLedgerRaw().nextGeneration, 2);
	});
});
