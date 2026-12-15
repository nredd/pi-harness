import { fileURLToPath } from "node:url";
import type { ViteUserConfig } from "vitest/config";
import { defineConfig } from "vitest/config";

/** Keep all executable workspace sources visible, even unimported files. */
export const sources = ["src/**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx}", "!src/**/*.d.{ts,mts,cts}"];

/** The home guard every suite runs behind: it fails a test that changes or reads the real home. */
const HOME_GUARD = fileURLToPath(new URL("../home-setup.ts", import.meta.url));
type TestOptions = NonNullable<ViteUserConfig["test"]>;

export interface PackageConfigOptions extends Omit<ViteUserConfig, "test"> {
	/** Coverage provider. Explicit on purpose: `istanbul` and `v8` are both in use, see `packages/subagents/vitest.config.ts`. */
	provider: "istanbul" | "v8";
	/** Where the reports go, relative to the Vitest root. Default `coverage/primary`. */
	reportsDirectory?: string;
	/** Put the home guard first in `setupFiles`. Default true; only a producer that never touches a home opts out. */
	homeGuard?: boolean;
	/**
	 * The package's own options (`pool`, `maxWorkers`, `testTimeout`, `server.deps`, `runner`, ...). `coverage` is merged over the
	 * shared block. `maxWorkers: 1` means serial FILES and is made so, see `definePackageConfig`.
	 */
	test: TestOptions;
}

/** Set up instrumentation and worker isolation. The repository accounts for the reports. */
export function definePackageConfig(
	include: string[],
	{ provider, reportsDirectory = "coverage/primary", homeGuard = true, test, ...config }: PackageConfigOptions,
): ViteUserConfig {
	const { coverage, setupFiles = [], ...rest } = test;
	const serial = rest.maxWorkers === 1;
	if (serial) delete process.env.VITEST_MAX_WORKERS;
	const setup = [...(homeGuard ? [HOME_GUARD] : []), ...[setupFiles].flat()];
	return defineConfig({
		...config,
		test: {
			...rest,
			...(serial ? { fileParallelism: false } : {}),
			...(setup.length > 0 ? { setupFiles: setup } : {}),
			coverage: {
				provider,
				reporter: ["text", "lcov", "json-summary"],
				reportsDirectory,
				reportOnFailure: true,
				include: include.filter((pattern) => !pattern.startsWith("!")),
				exclude: include.filter((pattern) => pattern.startsWith("!")).map((pattern) => pattern.slice(1)),

				...coverage,
			},
		},
	});
}
