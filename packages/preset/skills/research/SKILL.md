---
name: research
description: Investigate a question against high-trust primary sources and capture the findings as a cited Markdown file where the repo keeps such notes (or in the reply when it forbids them). Use when the user wants a topic researched, docs or API facts gathered, or reading legwork delegated.
---

Research is delegated, not done inline. Dispatch the work with a fresh context window:

- One question, a few sources: `Agent` with `subagent_type: "researcher"` and `run_in_background: true`, so you keep working while it reads. The `researcher` agent searches with `web_search` and `source_check`, fetches with `fetch_content`, and returns cited findings.
- A broad or multi-angle question: run the saved `deep-research` workflow (the session's workflow tool, `name: "deep-research"`) instead of hand-rolling fan-out. If the session registers no such workflow, use the `researcher` route above.

Either way the research follows three rules:

1. Investigate against **primary sources** (official docs, source code, specs, first-party APIs), not a secondary write-up of them. Follow every claim back to the source that owns it.
2. Cite each claim's source in the findings.
3. Save the findings as one Markdown file where the repo already keeps such notes. Match the existing convention; if there is none, pick a sensible place and say where. A repo that forbids investigation Markdown in its instructions wins: report the findings in the reply instead.
