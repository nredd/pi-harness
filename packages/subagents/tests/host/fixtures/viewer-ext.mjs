/** A child extension with its own renderers: on the tool definition, and through a renderer resolver. */
import { Text } from "@earendil-works/pi-tui";
import { Type } from "@sinclair/typebox";

export default function (pi) {
	const text = (value) => () => new Text(value, 0, 0);
	for (const name of ["fancy", "aliased", "gated"])
		pi.registerTool({
			name,
			label: name,
			description: name,
			parameters: Type.Object({}),
			execute: async (_id, _params, signal) => {
				// Holds the run open until the viewer stops it.
				if (name === "gated") await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
				return { content: [{ type: "text", text: "plain" }], details: {} };
			},
			...(name === "fancy" ? { renderCall: text("FANCY CALL"), renderResult: text("FANCY RESULT") } : {}),
		});
	pi.registerToolRenderer((name, next) =>
		name === "aliased" ? { renderCall: text("ALIAS CALL"), renderResult: text("RESOLVED") } : next(),
	);
}
