// Stock-only fixture for the one-off session proof. It imports Pi's own modules, which resolve
// only inside the upstream runtime, so no plain-Node test imports this file. It registers a
// synthetic model provider (no network, no credentials) that scripts one tool call and a final
// answer, plus the tool that records the marker. Run `session-proof.mjs`, not this file.
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

export const toolName = "upstream_smoke_tool";

export default function (pi) {
	const nonce = process.env.UPSTREAM_SMOKE_NONCE;
	if (!nonce) throw new Error("UPSTREAM_SMOKE_NONCE is required");
	const faux = fauxProvider({ provider: "synthetic", models: [{ id: "synthetic-1", name: "Synthetic" }] });
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall(toolName, { nonce })], { stopReason: "toolUse" }),
		fauxAssistantMessage("synthetic done"),
	]);
	pi.registerProvider(faux.provider);
	pi.registerTool({
		name: toolName,
		label: "Upstream smoke",
		description: "Record the upstream smoke marker",
		parameters: Type.Object({ nonce: Type.String() }),
		async execute(_id, params) {
			if (params.nonce !== nonce) throw new Error("unexpected nonce");
			await writeFile(join(process.cwd(), "tool-invoked"), `upstream-smoke-tool:${nonce}\n`, { flag: "wx" });
			return { content: [{ type: "text", text: `tool-ran:${nonce}` }], details: {} };
		},
	});
}
