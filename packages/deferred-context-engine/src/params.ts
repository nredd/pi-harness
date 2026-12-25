import { packageDefaults } from "./config.ts";
import { isObject, isString } from "./decode.ts";
import type { Parsed } from "./types.ts";

export const SEARCH_KIND_VALUES = ["tool", "skill", "all"] as const;

const searchKinds = new Set<unknown>(SEARCH_KIND_VALUES);

export const SEARCH_LIMIT_HARD_CAP = 20;

export const LIST_CAPABILITY_STATES = ["active", "deferred", "registered", "blocked", "hidden", "all"] as const;

const commands = new Set(["status", "audit", "apply", "reload", "config", "pins", "unpin", "blocked", "unblock"]);

const usage =
	"usage: /deferred status | audit | apply | reload | config | pins | unpin <tool>… | blocked | unblock <tool>… [--persist]";

export function parseToolNames(names: unknown): Parsed<string[]> {
	const error = { ok: false as const, error: "names must be a non-empty array of non-empty strings" };

	if (!Array.isArray(names) || names.length === 0) return error;
	const cleaned = [...names];

	if (cleaned.some((name) => !isString(name) || name.length === 0)) return error;

	return { ok: true, value: cleaned };
}

function searchLimit(raw: unknown, max: number | undefined): Parsed<number> {
	const cap = max === undefined || !Number.isInteger(max) || max < 1 ? packageDefaults().maxSearchResults : max;

	if (raw !== undefined && (!Number.isInteger(raw) || (raw as number) < 1))
		return { ok: false, error: "limit must be an integer >= 1" };

	return {
		ok: true,
		value: Math.max(1, Math.min(raw === undefined ? cap : (raw as number), cap, SEARCH_LIMIT_HARD_CAP)),
	};
}

export interface SearchToolsParams {
	query: string;
	limit: number;
	kind: (typeof SEARCH_KIND_VALUES)[number];
}

export function parseSearchToolsParams(
	params: unknown,
	opts: { maxSearchResults?: number } = {},
): Parsed<SearchToolsParams> {
	if (params == null || !isObject(params) || Array.isArray(params))
		return { ok: false, error: "search_tools params must be an object" };

	if (!isString(params.query)) return { ok: false, error: "query must be a string" };
	const kind = params.kind === undefined ? "all" : params.kind;

	if (!searchKinds.has(kind)) return { ok: false, error: "kind must be tool|skill|all" };
	const limit = searchLimit(params.limit, opts.maxSearchResults);

	return limit.ok ? { ok: true, value: { query: params.query, limit: limit.value, kind } } : limit;
}

/** `/deferred unblock <tool>…`, with `--persist` to save it. */
export interface UnblockCommand {
	ok: true;
	value: "unblock";
	names: string[];
	persist: boolean;
}

/** `/deferred unpin <tool>…`; no names asks for usage. */
export interface UnpinCommand {
	ok: true;
	value: "unpin";
	names: string[];
	persist?: undefined;
}

/** A parsed `/deferred` subcommand, or the usage error to show. */
export type DeferredCommand =
	| UnblockCommand
	| UnpinCommand
	| {
			ok: true;
			value: "status" | "audit" | "apply" | "reload" | "config" | "pins" | "blocked";
			names?: undefined;
			persist?: undefined;
	  }
	| { ok: false; error: string };

function parseUnblock(tokens: string[]): DeferredCommand {
	const names: string[] = [];
	let persist = false;

	for (const token of tokens) {
		if (token === "--persist") persist = true;
		else if (token.startsWith("-")) return { ok: false, error: usage };
		else names.push(token);
	}

	return { ok: true, value: "unblock", names, persist };
}

export function parseDeferredCommand(args: unknown): DeferredCommand {
	if (args == null || args === "") return { ok: true, value: "status" };

	if (!isString(args)) return { ok: false, error: usage };
	const trimmed = args.trim();

	if (!trimmed) return { ok: true, value: "status" };
	const tokens = trimmed.split(/\s+/);
	const command = tokens[0].toLowerCase();

	if (!commands.has(command)) return { ok: false, error: usage };

	if (command === "unblock") return parseUnblock(tokens.slice(1));

	if (command === "unpin") {
		const names = tokens.slice(1);

		return names.some((name) => name.startsWith("-"))
			? { ok: false, error: usage }
			: { ok: true, value: "unpin", names };
	}

	return tokens.length > 1 ? { ok: false, error: usage } : { ok: true, value: command as "status" };
}
