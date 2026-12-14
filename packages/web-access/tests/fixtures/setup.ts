import { capturePristine } from "./run-node.ts";

// Tests write and prune the fetched-content cache, so a cache root exported in the shell must never reach them.
delete process.env.PI_WEB_ACCESS_CACHE_ROOT;
process.env.METADATA_SERVER_DETECTION = "none";

capturePristine();
