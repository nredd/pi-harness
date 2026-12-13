/** Build Pi's real resource loader and package manager, refusing a home stock Pi cannot honor. */
import { homedir } from "node:os";
import { resolve } from "node:path";
import { DefaultPackageManager, DefaultResourceLoader } from "@earendil-works/pi-coding-agent";

type ResourceLoaderOptions = ConstructorParameters<typeof DefaultResourceLoader>[0];
type PackageManagerOptions = ConstructorParameters<typeof DefaultPackageManager>[0];

/**
 * `homeDir` was a fork-core option (nredd/pi#13). Stock Pi neither declares nor honors it: its automatic
 * `<home>/.agents/skills` root and its `~` expansion in settings always follow `process.env.HOME`, which this
 * package never mutates. A child is therefore only built for a home that already is the process home (so Pi's
 * own expansion is the injected home's); any other is refused.
 */
export function assertHomeHonored(homeDir: string | undefined): void {
	if (homeDir === undefined) return;
	const processHome = homedir(); // POSIX: `$HOME` when set, as Pi reads it
	if (resolve(homeDir) === resolve(processHome)) return;
	throw new Error(
		`Cannot build a child for home ${homeDir}: stock Pi resolves its home from the process (${processHome}) and ` +
			"does not support a distinct child home. Run the child under that home instead.",
	);
}

/** Build Pi's package manager for `homeDir`, or refuse a home that is not the process home. */
export function createHomePackageManager(options: PackageManagerOptions, homeDir?: string): DefaultPackageManager {
	assertHomeHonored(homeDir);
	return new DefaultPackageManager(options);
}

/** Build Pi's resource loader for `homeDir`, or refuse a home that is not the process home. */
export function createHomeResourceLoader(options: ResourceLoaderOptions, homeDir?: string): DefaultResourceLoader {
	assertHomeHonored(homeDir);
	return new DefaultResourceLoader(options);
}
