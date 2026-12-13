/** Loaded only by terminal scenarios. Fleet tests send /reload as raw editor keys. */
import type { HarnessOptions } from "@nredd/pi-test-lib/harness";
import { createInteractiveHarness as createHost } from "@nredd/pi-test-lib/interactive";

export type { InteractiveHarness } from "@nredd/pi-test-lib/interactive";

/** Fence the actual reload, which starts on nextTick and continues past session_start. */
export async function createInteractiveHarness(options: HarnessOptions) {
	const host = await createHost({ ...options, columns: 160, rows: 40 });
	const { session } = host.harness;
	let pendingReload: Promise<void> | undefined;
	const reload = session.reload.bind(session);
	session.reload = (options) => {
		pendingReload = reload(options);
		return pendingReload;
	};

	const { settle } = host;
	host.settle = async () => {
		await new Promise<void>((resolve) => process.nextTick(resolve));
		if (pendingReload) {
			const result = pendingReload;
			pendingReload = undefined;
			await result;
		}
		await settle();
	};
	return host;
}
