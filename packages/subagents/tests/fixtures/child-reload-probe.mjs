import { Type } from "@sinclair/typebox";

export default function (pi) {
	const state = globalThis[Symbol.for("subagents:child-reload-probe")];
	state.factories++;
	pi.on("session_start", async () => {
		state.starts++;
	});
	pi.on("session_shutdown", async () => {
		state.shutdowns++;
	});
	pi.registerCommand("child-reload-probe", {
		description: "Probe child command reload",
		handler: async (_args, ctx) => {
			await ctx.reload();
			state.returned++;
		},
	});
	for (const name of ["reload_allowed", "reload_denied"]) {
		pi.registerTool({
			name,
			label: name,
			description: "Count executions",
			parameters: Type.Object({}),
			async execute() {
				state[name]++;
				return { content: [{ type: "text", text: "done" }] };
			},
		});
	}
}
