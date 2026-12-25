# @nredd/pi-test-lib

Shared development helpers for stock Pi extensions. This private workspace builds ES modules and declarations for a future npm release. The published interface is the explicit export map in [package.json](package.json).

```ts
import { FakeClock } from "@nredd/pi-test-lib/clock";
import { makeTestTempDir } from "@nredd/pi-test-lib/temp-dir";
import { expect, test } from "vitest";

test("advances deterministically", ({ onTestFinished }) => {
  const clock = new FakeClock();
  const start = clock.now();
  const directory = makeTestTempDir("fixture-", onTestFinished);
  clock.advance(10);
  expect(clock.now()).toBe(start + 10);
  expect(directory).toBeTruthy();
});
```

Use `deferred` for synchronization, `git` for disposable repositories, and `sandbox`, `isolated-home` and `run-tree` for isolated process tests. The `pi`, `harness`, `resources`, `interactive`, `probe` and `stock-rpc` helpers create recording contexts, real SDK sessions, terminal fixtures, interactive probes and in-process RPC runs. The `faux` primitives construct tool calls and observe events. `terminal` paints rendered rows into a headless terminal and reports each cell's text, colors, weight, faintness and inversion, so a styling assertion holds for any spelling of the escape sequences. `retention` records what a tool's renderers draw and counts what a row still holds after a garbage collection. Keep product models, response sequences and expected requests in the consuming package's own tests.

The Vitest launcher, worker setup, config factory, runtime builder, conformance corpus and repository policy utilities stay internal. They never import the products under test.

Run `npm run build` in this package after changing public sources. Run `make check` here for the Node and Bun suites. The `contract` target installs the supplied archive in a temporary project, imports every public subpath and compiles an example against the emitted declarations.
