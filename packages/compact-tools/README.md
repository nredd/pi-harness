# @nredd/pi-compact-tools

A render-only stock Pi extension that groups consecutive `read`, `grep`, `find` and `ls` calls and compacts tool output. `edit` rows include added and removed line counts. Errors remain visible, and clicking a row or using Pi's global expansion opens the native renderer where available.

The harness preset loads this package from its installed checkout. Subagent tools use their own renderers by default. Use `/compact-tools` to inspect and change display settings; upstream documents the available modes and grouping rules in its [README](https://github.com/moonqianqiu/pi-compact-tools#readme).

This package copies [`moonqianqiu/pi-compact-tools`](https://github.com/moonqianqiu/pi-compact-tools) version 0.7.11 at commit `55cabf1120d179ec8219618b1e53659fbb36fd8d2a48c73800aec65b885516c5`. The original authorship and [MPL-2.0 license](LICENSE) are retained. Local changes adapt the source, tests and package to this repository.
