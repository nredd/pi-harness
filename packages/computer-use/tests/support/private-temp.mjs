// Vitest setup. The launcher's temp root inherits the umask, so a umask of 002 leaves it group-writable, and the
// release journal and persistent browser profiles both refuse a group-writable ancestor by design.
import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";

// Only a root the launcher created: it sets this variable, and removes that root after the run.
if (process.env.PI_COMPUTER_USE_TEST_HOME) chmodSync(tmpdir(), 0o700);
