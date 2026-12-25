export default function probe(pi) {
	pi.on("session_start", () => {
		const agent = pi.getAllTools().find((tool) => tool.name === "Agent");
		globalThis[Symbol.for("pi-subagents:context-probe")]?.({
			event: "start",
			agent,
			manager: globalThis[Symbol.for("pi-subagents:manager")],
		});
	});
	pi.on("session_shutdown", () => {
		globalThis[Symbol.for("pi-subagents:context-probe")]?.({
			event: "shutdown",
			manager: globalThis[Symbol.for("pi-subagents:manager")],
		});
	});
}
