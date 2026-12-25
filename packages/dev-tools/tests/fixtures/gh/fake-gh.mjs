#!/usr/bin/env node
import { appendFileSync, existsSync } from "node:fs";

/** What the fake prints as a stored token, in two halves so that no scanner reads one here. */
const SYNTHETIC_LOGIN = "stored-login-" + "0123456789abcdef";
const args = process.argv.slice(2);
const { FAKE_GH_MODE: mode = "ok", FAKE_GH_LOG: log, FAKE_GH_RL: rate, GH_DEBUG: debug, GH_TOKEN: token } = process.env;
// Set or unset only, never the value.
const tokens = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
const state = tokens.map((key) => `${key}=${process.env[key] === undefined ? "unset" : "set"}`).join(" ");

/**
 * `gh auth token --hostname <host>`: prints the token. `FAKE_GH_LOGINS` lists the hosts with a stored login, all
 * of them when unset; `once` answers yes a single time. As in `gh`, an environment token answers for any host.
 */
function authToken(host) {
	const { FAKE_GH_LOGINS: logins } = process.env;
	const asked = log && existsSync(`${log}.auth`);
	if (log) appendFileSync(`${log}.auth`, `${args.join(" ")} ${state}\n`);
	const stored = logins === undefined || (logins === "once" ? !asked : logins.split(",").includes(host));
	if (stored || tokens.some((key) => process.env[key] !== undefined)) {
		console.log(SYNTHETIC_LOGIN);
		console.error(SYNTHETIC_LOGIN);
	} else {
		console.error(`no oauth token found for ${host}`);
		process.exitCode = 1;
	}
}

if (args[0] === "auth") {
	authToken(args[3]);
	process.exit();
}
if (log) {
	appendFileSync(log, `${args.join(" ")}\n`);
	appendFileSync(`${log}.env`, `${state}\n`);
}

const auth = "To get started with GitHub CLI, please run: gh auth login";
const missing = "gh: Not Found (HTTP 404)";
const sample = "ghp_" + "0123456789abcdefghijklmnop";
const errors = {
	rate: "gh: API rate limit exceeded (HTTP 429)",
	forbidden: "gh: Resource not accessible (HTTP 403)",
	notfound: missing,
	auth,
	tokenerr: `bad creds ${token} ${sample}`,
	ctrl: `boom \x1b[31mred\x1b[0m \0 ${"z".repeat(400)}`,
	"checks-none": "no checks reported on the 'x' branch",
	"checks-notfound": missing,
	"checks-auth": auth,
};

if (args[0] === "api" && args.at(-1) === "rate_limit") {
	const now = Math.floor(Date.now() / 1000);
	const core = { limit: 5000, remaining: rate === "plenty" ? 4000 : 0, reset: now + 600 };
	const graphql = { limit: 5000, remaining: 4000, reset: now + 3000 };
	if (rate === "fail") {
		console.error("boom");
		process.exitCode = 1;
	} else {
		console.log(JSON.stringify(rate === "junk" ? {} : { resources: { core, graphql } }));
	}
} else if (Object.hasOwn(errors, mode)) {
	console.error(errors[mode]);
	process.exitCode = mode === "auth" ? 4 : 1;
} else if (mode === "pending" || mode === "failing") {
	console.log(JSON.stringify([{ name: "a", bucket: mode === "pending" ? "pending" : "fail" }]));
	process.exitCode = mode === "pending" ? 8 : 1;
} else if (mode === "big" || mode === "token") {
	// Repeat the synthetic credentials beyond the output cap to exercise spill redaction.
	const marker = mode === "token" ? `leak ${sample} and Bearer abcdefgh12345678 and ${token}` : "";
	console.log(marker, `\n${"x".repeat(64)}\n`.repeat(3000), marker);
} else if (mode === "checks-garbage" || mode === "silent") {
	if (mode === "checks-garbage") console.log("not json");
	process.exitCode = 1;
} else if (mode === "ok") {
	console.log(JSON.stringify({ argv: args.join(" "), debug: debug ?? "unset" }));
}
