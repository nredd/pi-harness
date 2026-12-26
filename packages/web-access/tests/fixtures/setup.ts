import { afterEach, vi } from "vitest";
import { assertNoRefusedLookups, installDnsGuard } from "./dns-guard.ts";
import { capturePristine } from "./run-node.ts";

vi.mock("node:dns/promises", async () => ({ lookup: (await import("./dns-guard.ts")).lookup }));
installDnsGuard();
afterEach(assertNoRefusedLookups);

// Tests write and prune the fetched-content cache, so a cache root exported in the shell must never reach them.
delete process.env.PI_WEB_ACCESS_CACHE_ROOT;
delete process.env.PI_WEB_ACCESS_ALLOW_HTTP_BASE_URLS;
delete process.env.CLOUDFLARE_GATEWAY_ID;
process.env.METADATA_SERVER_DETECTION = "none";

// Config lookups fall back to ~/.pi/agent/web-search.json, so a developer's own config (for example
// webSearch.allowedProviders) must not reach tests that don't write one.
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.XDG_CONFIG_HOME;
// run-vitest sets the isolated home before launching Node or Bun.

capturePristine();
