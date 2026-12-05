#!/usr/bin/env node
/** Stand-in for `bun`: requires `--bun --no-install <entry> ...args`, then runs the entry under Node. */
const [flag, noInstall, entry, ...rest] = process.argv.slice(2);
if (flag !== "--bun" || noInstall !== "--no-install") process.exit(99);
process.env.FAKE_BUN = "1";
process.argv = [process.argv[0], entry, ...rest];
await import(entry);
