/**
 * Selection guards for retry confirmation (the only confirmation left, #1720). Terminal errors are never
 * confirmed at settle, so there is nothing to invalidate; `recovery.test.ts` pins that they stay inert.
 */
import { it } from "vitest";
import { RETRY, verifyOwnership } from "../fixtures/ownership.ts";

it.each(["pin", "other-profile", "away-and-back", "shutdown", "abort"] as const)(
	"does not commit stale retry recovery after %s during confirmation",
	async (change) => verifyOwnership(change, RETRY),
);
