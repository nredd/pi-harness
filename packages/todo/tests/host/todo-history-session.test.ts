/** Historical transcript snapshots through the real resource loader, renderer cache and resize. */
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { reload as reloadHost, TodoFixture, todo, turn } from "./todo-support.ts";

it("reload and resize are expected to retain historical row subjects (stock layout unverified)", async () => {
	const fixture = await TodoFixture.create();
	let loads = 0;
	try {
		const host = await fixture.start(140, 60, () => {
			loads++;
		});
		await turn(host, [
			todo({ action: "create", subject: "historical subject" }),
			todo({ action: "update", id: 1, status: "in_progress" }),
			todo({ action: "update", id: 1, subject: "today's subject" }),
		]);
		const file = host.harness.sessionManager.getSessionFile();
		if (!file) throw new Error("History scenario requires a persisted session");
		expect(readFileSync(file, "utf8")).toContain("historical subject");
		expect(readFileSync(file, "utf8")).toContain("today's subject");
		const session = host.harness.session;
		const reload = vi.spyOn(session.resourceLoader, "reload");
		await reloadHost(host);
		expect(reload).toHaveBeenCalledTimes(1);
		expect(loads).toBe(2);
		expect(host.harness.session).toBe(session);
		expect(host.harness.sessionManager.getSessionFile()).toBe(file);
		expect(host.viewport().join("\n")).toContain("todo → historical subject");

		// Unverified stock layout: the subject and status are expected on two consecutive painted rows.
		host.resize(100, 60);
		await host.settle();
		expect(
			host
				.viewport()
				.map((row) => row.trim())
				.filter(Boolean)
				.join("\n"),
		).toContain("todo → historical subject\n◐ in progress");
		expect(host.terminal.columns).toBe(100);
	} finally {
		vi.restoreAllMocks();
		await fixture.dispose();
	}
});
