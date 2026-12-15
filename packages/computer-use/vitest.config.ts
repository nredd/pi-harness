import { definePackageConfig } from "../test-lib/src/vitest-package.ts";

const config = definePackageConfig(
	[
		"src/**/*.ts",
		"src/**/*.mjs",
		"scripts/build-native.mjs",
		"scripts/make-signing-cert.mjs",
		"scripts/setup-helper.mjs",
		"scripts/rust-coverage.mjs",
		"scripts/swift-coverage.mjs",
		"!src/platform/types.ts",
	],
	{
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
		},
	},
);

export default config;
