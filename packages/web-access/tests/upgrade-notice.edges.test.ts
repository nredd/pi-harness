import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test, vi } from "vitest";
import { showUpgradeNotice } from "../src/upgrade-notice.ts";
import { tempDir } from "./fixtures/harness.ts";

test("reports only release highlights in range and counts bullets omitted from the notice", async () => {
	const dir = tempDir("pi-upgrade-edges-");
	await writeFile(join(dir, "last-seen-version.json"), JSON.stringify({ version: "0.44.0" }));
	const changelog = join(dir, "CHANGELOG.md");
	await writeFile(
		changelog,
		[
			"## [0.49.0]",
			"### Highlights",
			"- future",
			"## [0.48.0]",
			"### Highlights",
			"- [first](https://example.test/)",
			"- second",
			"- third",
			"- fourth",
			"- fifth",
			"- sixth",
			"## [0.47.0]",
			"### Added",
			"- not a highlight",
			"## [0.46.0]",
			"### Highlights",
			"No highlights",
			"## [0.44.0]",
			"### Highlights",
			"- already seen",
		].join("\n"),
	);
	const notify = vi.fn<(message: string, type: "info") => void>();
	await showUpgradeNotice({ hasUI: true, ui: { notify } }, dir, changelog, "0.48.0");
	assert.equal(notify.mock.calls.length, 1);
	const [message, type] = notify.mock.calls[0];
	assert.equal(type, "info");
	assert.match(message, /- first\n- second\n- third\n- fourth\n- fifth\n\.\.\.and 1 more/);
	assert.doesNotMatch(message, /example\.test|sixth|future|not a highlight|already seen/);
});
