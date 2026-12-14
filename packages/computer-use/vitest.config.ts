import { definePackageConfig } from "../../scripts/vitest-package.ts";

// `computer-use-vitest`: the JS/TS runtime slice these suites measure; `computer-use` also inventories native and docs source.

/**
 * Files already at 0 uncovered lines, functions, branches and statements on every OS (#645 T0). The policy schema has
 * no per-file pins, so Vitest enforces them: any regression fails `npm test` even inside the aggregate cap.
 */
const ZERO_UNCOVERED_FILES = [
	"scripts/build-native.mjs",
	"scripts/make-signing-cert.mjs",
	"scripts/rust-coverage.mjs",
	"scripts/setup-helper.mjs",
	"src/actions.ts",
	"src/bridge.ts",
	"src/cdp.ts",
	"src/config.ts",
	"src/contract.ts",
	"src/desktop.ts",
	"src/find-params.ts",
	"src/index.ts",
	"src/note.ts",
	"src/outline-store.ts",
	"src/outline.ts",
	"src/output.ts",
	"src/permissions.ts",
	"src/platform/architecture.ts",
	"src/platform/coerce.ts",
	"src/platform/index.ts",
	"src/platform/linux/backend.ts",
	"src/platform/linux/helper.ts",
	"src/platform/linux/wsl-helper.ts",
	"src/platform/linux/wsl.ts",
	"src/platform/macos/backend.ts",
	"src/platform/macos/browser.ts",
	"src/platform/macos/helper-path.mjs",
	"src/platform/macos/helper.ts",
	"src/platform/macos/permissions.ts",
	"src/platform/reply-lost.ts",
	"src/platform/windows/backend.ts",
	"src/platform/windows/helper.ts",
	"src/root-selection.ts",
	"src/runtime.ts",
	"src/state.ts",
	"src/view.ts",
];

// `istanbul` like the other Pi-loading packages; caps in `coverage/policy.json`.
const config = definePackageConfig("computer-use-vitest", {
	provider: "istanbul",
	test: {
		// Legacy `test/*.test.mjs` plus the standard `tests/*.test.ts`; new tests belong in `tests/` (#860).
		include: ["test/**/*.test.mjs", "tests/**/*.test.ts"],
		// The suites came from `node --test` and chained `node`/`tsx` scripts, which ran one at a time.
		// Keep that: real process groups, Swift/cargo builds and git fixtures share the host. Forks like
		// `dev-tools`, one worker like `resource-sampler`.
		pool: "forks",
		maxWorkers: 1,
		// The `dev-tools` default. Slowest warm case on an M-series Mac is ~10.1 s (`async` signal
		// observer). The two `async` cases that wait out TERM/KILL escalation, the two cold-cache
		// `swiftc` invariants (INV-8, INV-17) and the `macos-native-pure` Swift compile carry their
		// own derived budgets.
		testTimeout: 20_000,
		coverage: {
			// The launcher marks the Bun run, held by its aggregate zero budget; keep the per-file pins on Node.
			thresholds:
				process.env.PI_EXPECT_BUN_RUNTIME === "1"
					? undefined
					: Object.fromEntries(
							ZERO_UNCOVERED_FILES.map((path) => [
								path,
								{ lines: 100, functions: 100, branches: 100, statements: 100 },
							]),
						),
		},
	},
});

export default config;
