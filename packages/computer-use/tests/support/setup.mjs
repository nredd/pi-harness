// Vitest setup.
import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// `fake-browser.mjs` exits once this process is gone. It cannot ask for its parent's pid itself: a parent that
// dies while the browser starts has already been replaced by the reaper.
process.env.FAKE_BROWSER_OWNER_PID = String(process.pid);

// The launcher's temp root inherits the umask, so a umask of 002 leaves it group-writable, and the release journal
// and persistent browser profiles both refuse a group-writable ancestor by design. The launcher makes the temp root
// a sibling of the home it names; any other directory is left alone.
const home = process.env.PI_COMPUTER_USE_TEST_HOME;
if (home && path.dirname(home) === path.dirname(tmpdir())) chmodSync(tmpdir(), 0o700);
