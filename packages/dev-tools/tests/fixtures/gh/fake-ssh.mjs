#!/usr/bin/env node
/** `ssh -G <alias>` for host alias tests: logs the argv and answers from a fixed alias table. */
import { appendFileSync } from "node:fs";

const [flag, alias] = process.argv.slice(2);
if (process.env.FAKE_SSH_LOG) appendFileSync(process.env.FAKE_SSH_LOG, `${flag} ${alias}\n`);
const aliases = {
	"work.github.com": "github.com",
	"github-work": "github.com",
	"github-443": "ssh.github.com",
	"ghe-work": "GHE.example",
};
if (alias === "slow") setTimeout(() => {}, 30_000);
else if (alias === "broken") process.exitCode = 255;
else console.log(`user git\nhostname ${aliases[alias] ?? alias}\nport 22`);
