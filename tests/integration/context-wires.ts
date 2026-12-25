/**
 * The provider request formats the loopback model server speaks. Each one reads its request into the shape of an
 * Anthropic Messages request, so one policy and one set of rules cover them all, and streams a decision back.
 */

/** A JSON object of a provider's request, as far as it is read here. */
interface Item {
	type?: string;
	role?: string;
	name?: string;
	arguments?: unknown;
	content?: unknown;
	output?: unknown;
	result?: unknown;
	tools?: Tool[];
}
interface Tool {
	type?: string;
	name?: string;
	defer_loading?: boolean;
}
interface Block {
	type: string;
	text?: string;
	name?: string;
	input?: Record<string, unknown>;
	content?: string | Block[];
}
/** One entry of the request history. */
export interface Message {
	role: string;
	content: string | Block[];
}
const SENT = new WeakMap<Message, string>();
/** A message that isn't Anthropic's exactly as it was sent, so a byte the reading drops still shows as a change. */
export const sent = (message: Message): string | undefined => SENT.get(message);
function asSent(item: unknown, message: Message): Message {
	SENT.set(message, JSON.stringify(item));
	return message;
}
/** The parts of a model request that the policy and the rules read. */
export interface ModelRequest {
	model: string;
	thinking?: unknown;
	output_config?: unknown;
	tool_choice?: unknown;
	/** Everything else in a request that isn't Anthropic's, which the provider's cache may also depend on. */
	settings?: unknown;
	tools?: { name: string; defer_loading?: boolean }[];
	system?: Block[];
	messages: Message[];
}
/** What the model answers: tool calls or text. */
export interface Answer {
	calls?: { name: string; input: Record<string, unknown> }[];
	text?: string;
}
type Events = { type: string; [key: string]: unknown }[];
/** One provider format. */
export interface Wire {
	/** The built-in provider that speaks it, and the key its entry in `models.json` needs. */
	provider: string;
	credentials: Record<string, unknown>;
	/** What `settings.json` needs for Pi to speak this format. */
	settings?: Record<string, unknown>;
	/** Whether a request marks what to cache. The other formats cache whatever prefix repeats. */
	breakpoints?: true;
	/** The request path below the server's root. */
	path: string;
	read(body: unknown): ModelRequest;
	/** The server-sent events of one answer, which reports `tokens` of input. */
	events(model: string, id: number, tokens: number, answer: Answer): string;
}

const text = (value: string): Block[] => [{ type: "text", text: value }];
const sse = (events: Events, name: (event: Events[number]) => string | undefined): string =>
	events.map((event) => `${name(event) ? `event: ${name(event)}\n` : ""}data: ${JSON.stringify(event)}\n\n`).join("");

const anthropic: Wire = {
	provider: "anthropic",
	credentials: { apiKey: "synthetic" },
	breakpoints: true,
	path: "/v1/messages",
	read: (body) => body as ModelRequest,
	events(model, id, tokens, { calls, text: answer }) {
		const events: Events = [
			{
				type: "message_start",
				message: {
					id: `msg_${id}`,
					type: "message",
					role: "assistant",
					model,
					content: [],
					usage: { input_tokens: tokens, output_tokens: 1 },
				},
			},
		];
		const blocks = calls
			? calls.map(({ name, input }, n) => ({
					start: { type: "tool_use", id: `toolu_${id}_${n}`, name, input: {} },
					delta: { type: "input_json_delta", partial_json: JSON.stringify(input) },
				}))
			: [{ start: { type: "text", text: "" }, delta: { type: "text_delta", text: answer } }];
		for (const [index, { start, delta }] of blocks.entries())
			events.push(
				{ type: "content_block_start", index, content_block: start },
				{ type: "content_block_delta", index, delta },
				{ type: "content_block_stop", index },
			);
		events.push(
			{
				type: "message_delta",
				delta: { stop_reason: calls ? "tool_use" : "end_turn" },
				usage: { input_tokens: tokens, output_tokens: 3 },
			},
			{ type: "message_stop" },
		);
		return sse(events, ({ type }) => type);
	},
};

/** The text of an OpenAI or Google content list. */
const joined = (content: unknown): string =>
	typeof content === "string"
		? content
		: ((content ?? []) as { text?: string }[]).map((part) => part.text ?? "").join("\n");

/** One OpenAI Responses input item as a message. */
function openAiMessage(item: Item): Message {
	if (item.type === "function_call")
		return asSent(item, {
			role: "assistant",
			content: [{ type: "tool_use", name: item.name, input: JSON.parse(String(item.arguments || "{}")) }],
		});
	if (item.type === "function_call_output")
		return asSent(item, { role: "user", content: [{ type: "tool_result", content: joined(item.output) }] });
	if (item.type === "message" || item.type === undefined) {
		const role = item.role === "developer" ? "system" : String(item.role);
		return asSent(item, { role, content: text(joined(item.content)) });
	}
	// Reasoning and settings have nothing the policy reads.
	return asSent(item, { role: "system", content: [] });
}

/** Both OpenAI Responses formats. The system prompt is the first developer item, and Codex puts its tools before it. */
function openAiRead(body: unknown): ModelRequest {
	const { model, input, tools, ...settings } = body as { model: string; input: Item[]; tools?: Tool[] };
	const items = [...input];
	const declared = tools ?? (items[0]?.type === "additional_tools" ? (items.shift()?.tools ?? []) : []);
	const lead = items[0]?.role === "developer" ? items.shift() : undefined;
	return {
		model,
		settings,
		tools: declared.map((tool) => ({ ...tool, name: tool.name ?? String(tool.type) })),
		system: lead ? text(joined(lead.content)) : [],
		messages: items.map(openAiMessage),
	};
}

function openAiEvents(model: string, id: number, tokens: number, { calls, text: answer }: Answer): string {
	const response = { id: `resp_${id}`, object: "response", model, status: "in_progress", output: [] };
	const items = calls
		? calls.map(({ name, input }, n) => ({
				type: "function_call",
				id: `fc_${id}_${n}`,
				call_id: `call_${id}_${n}`,
				name,
				arguments: JSON.stringify(input),
				status: "completed",
			}))
		: [
				{
					type: "message",
					id: `msg_${id}`,
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: answer, annotations: [] }],
				},
			];
	const events: Events = [{ type: "response.created", response }];
	for (const [output_index, item] of items.entries()) {
		const empty = "arguments" in item ? { ...item, arguments: "" } : { ...item, content: [] };
		events.push({ type: "response.output_item.added", output_index, item: empty });
		if ("arguments" in item)
			events.push({
				type: "response.function_call_arguments.delta",
				output_index,
				item_id: item.id,
				delta: item.arguments,
			});
		else
			events.push({
				type: "response.output_text.delta",
				output_index,
				item_id: item.id,
				content_index: 0,
				delta: answer,
			});
		events.push({ type: "response.output_item.done", output_index, item });
	}
	events.push({
		type: "response.completed",
		response: {
			...response,
			status: "completed",
			output: items,
			usage: {
				input_tokens: tokens,
				input_tokens_details: { cached_tokens: 0 },
				output_tokens: 3,
				output_tokens_details: { reasoning_tokens: 0 },
				total_tokens: tokens + 3,
			},
		},
	});
	return sse(
		events.map((event, sequence_number) => ({ ...event, sequence_number })),
		({ type }) => type,
	);
}

const openai: Wire = {
	provider: "openai",
	credentials: { apiKey: "synthetic" },
	path: "/responses",
	read: openAiRead,
	events: openAiEvents,
};

/** Pi reads the ChatGPT account from the access token, so the key has to be a token with that claim. */
const claim = Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "synthetic" } }));
const codex: Wire = {
	provider: "openai-codex",
	credentials: { apiKey: `e30.${claim.toString("base64")}.c2ln` },
	// Codex otherwise opens a WebSocket, which carries the same request.
	settings: { transport: "sse" },
	path: "/codex/responses",
	read: openAiRead,
	events: openAiEvents,
};

/** One Google Interactions step as a message. */
function googleMessage(step: Item): Message {
	if (step.type === "function_call") {
		const input = step.arguments as Record<string, unknown>;
		return asSent(step, { role: "assistant", content: [{ type: "tool_use", name: step.name, input }] });
	}
	if (step.type === "function_result")
		return asSent(step, { role: "user", content: [{ type: "tool_result", content: joined(step.result) }] });
	if (step.type === "thought") return asSent(step, { role: "assistant", content: [] });
	const role = step.type === "user_input" ? "user" : "assistant";
	return asSent(step, { role, content: text(joined(step.content)) });
}

const google: Wire = {
	provider: "google-ai-ultra",
	credentials: { apiKey: "synthetic", headers: { Authorization: "Bearer synthetic" } },
	path: "/interactions:createPerUserQuota",
	read(body) {
		const {
			model,
			system_instruction = "",
			input,
			tools = [],
			...settings
		} = body as {
			model: string;
			system_instruction?: string;
			input: Item[];
			tools?: { name: string }[];
		};
		return { model, settings, tools, system: text(system_instruction), messages: input.map(googleMessage) };
	},
	events(_model, id, tokens, { calls, text: answer }) {
		const steps = calls
			? calls.map(({ name, input }, n) => ({
					step: { type: "function_call", id: `call_${id}_${n}`, name, arguments: {} },
					delta: { type: "arguments_delta", arguments: JSON.stringify(input) },
				}))
			: [{ step: { type: "model_output" }, delta: { type: "text", text: answer } }];
		const events: Events = steps.flatMap(({ step, delta }, index) => [
			{ type: "step.start", index, step },
			{ type: "step.delta", index, delta },
			{ type: "step.stop", index },
		]);
		events.push({
			type: "interaction.completed",
			interaction: {
				id: `interaction_${id}`,
				status: calls ? "requires_action" : "completed",
				usage: { total_input_tokens: tokens, total_output_tokens: 3, total_tokens: tokens + 3 },
			},
		});
		return sse(
			events.map(({ type, ...event }) => ({ type, event_type: type, ...event })),
			() => undefined,
		);
	},
};

/** The name Pi gives a format's API. */
export type WireName = "anthropic-messages" | "openai-responses" | "openai-codex-responses" | "google-interactions";
/** Every format. */
export const WIRES: Record<WireName, Wire> = {
	"anthropic-messages": anthropic,
	"openai-responses": openai,
	"openai-codex-responses": codex,
	"google-interactions": google,
};
