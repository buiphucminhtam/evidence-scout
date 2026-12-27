# Evidence Scout

Evidence Scout is a plain Node.js citation verification agent instrumented with Sentry Agent Tracing (`@sentry/node` `11.29.0`). Given a claim, an alleged verbatim quote, and a target URL, it fetches the page, searches the full buffered text for the quote, and reports `SUPPORTED`, `NOT_SUPPORTED`, or `CANNOT_VERIFY`.

## Key Findings (Local `Qwen3-4B Q4_K_M`, GTX 1650 4 GB VRAM, `n_ctx = 6144`)

| Round | Dataset | Code | Correct | Unread-page verdicts | Context overflows | Total tokens | Mean / p95 ms | Tool errors |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| `round-1` | 24 short fixtures | baseline | 23/24 (95.8%) | n/a | 0 | 62,924 | 13,943 / 17,640 | 3 |
| `round-1b` | 24 short fixtures | baseline | 24/24 (100.0%) | n/a | 0 | 62,919 | 12,653 / 15,985 | 3 |
| `round-2` | 24 short fixtures | fixed | 24/24 (100.0%) | 0 | 0 | 75,655 | 13,546 / 16,664 | 3 |
| `round-2b` | 24 short fixtures | fixed | 23/24 (95.8%) | 0 | 0 | 75,637 | 13,427 / 16,631 | 3 |
| `live-1` | 40 real web pages | baseline | 19/40 (47.5%) | 13 | 4 | 165,736 | 17,976 / 41,757 | 3 |
| `live-2` | 40 real web pages | fixed | 40/40 (100.0%) | 0 | 0 | 153,079 | 16,102 / 21,244 | 3 |
| `holdout-1` | 24 unseen real | baseline | 17/24 (70.8%) | 10 | 3 | 87,100 | 16,974 / 22,982 | 0 |
| `holdout-2` | 24 unseen real | fixed | 24/24 (100.0%) | 0 | 0 | 96,376 | 18,301 / 23,603 | 0 |

The holdout pages were captured after the fixes were frozen and share no URL with the 40-page set. On them the fixed agent used 10.6% more tokens than the baseline.

Sanitized per-round JSON summaries (with local paths and third-party HTML removed) live in `results/`. Raw run logs (`runs/`) and captured HTML snapshots (`.live-snapshots/`) are gitignored.

## Architecture

- **Runtime**: Plain Node.js ESM (`>= 22.0.0`), zero agent frameworks, `@sentry/node` (`^11.29.0`) as the only runtime dependency.
- **Model interface**: OpenAI-compatible Chat Completions API via `MODEL_BASE_URL` and `MODEL_NAME`. `src/model-client.mjs` ignores `OPENAI_API_KEY` and refuses non-local hosts unless `ALLOW_REMOTE_MODEL=1` is set.
- **Three tools** (`src/tools.mjs`):
  - `fetch_page({ url })`: fetches HTTP status, extracts visible plain text from up to 4 MB of raw HTML into the session buffer (stripping `<script>`, `<style>`, `<noscript>`, `<svg>`, `<template>`, and unclosed trailing tags; decoding HTML entities), and returns a bounded 1,200-char preview plus `page_fully_read`, `truncated`, and `readable` flags.
  - `find_quote({ url, quote })`: runs normalized verbatim search across the entire buffered page; on a miss, returns term-overlap counts and the closest 460-char passage window from anywhere on the page.
  - `report_verdict({ verdict, matched_quote, reason })`: records `SUPPORTED`, `NOT_SUPPORTED`, or `CANNOT_VERIFY`, rejecting `NOT_SUPPORTED` with `IncompletePageReadError` if `page_fully_read` is `false`.

## Sentry Agent Tracing Instrumentation

Manual instrumentation in `src/sentry.mjs` and `src/agent.mjs` follows the Sentry Node.js Agent Tracing specification:

- Root span: `gen_ai.invoke_agent` (`invoke_agent Evidence Scout`) inside `Sentry.withIsolationScope` + `Sentry.setConversationId()`, OTEL `{ role, parts }` messages, system instructions in `gen_ai.system_instructions`, aggregated token counts, and custom `evidence.*` audit fields (`evidence.case_id`, `evidence.round`, `evidence.expected_verdict`, `evidence.reported_verdict`, `evidence.quote_tool_verified`, `evidence.phantom_support`, `evidence.page_fully_read`, `evidence.page_truncated`, `evidence.unread_page_verdict`, `evidence.verdict_correct`).
- Child model spans: `gen_ai.chat` (`chat <model>`) recording requested/returned model names, input/output/total tokens, and OTEL message history.
- Child tool spans: `gen_ai.execute_tool` (`execute_tool <tool_name>`) emitted as siblings of `gen_ai.chat` with `gen_ai.tool.call.arguments`, `gen_ai.tool.call.result`, and `status: error` + `error.type` on HTTP errors or guard rejections.

## Quick Start and Tests

```bash
npm install
npm test
node src/run-benchmark.mjs --dry-truth
```

`npm test` uses a local mock model server (`src/mock-model-server.mjs`) and an in-memory `@sentry/node` v11 transport to verify Span Streaming v2 `gen_ai.*` envelopes, HTML stripping/entity decoding, deep-quote search past 32 KB, and unread-page guards. Mock metrics are never used in published benchmark tables.

## Running Against a Local Model and Sentry

Set environment variables in your shell (or use a gitignored env file with `node --env-file`):

```bash
export MODEL_BASE_URL="http://127.0.0.1:18080/v1"
export MODEL_NAME="qwen3-4b"
export SENTRY_DSN="https://<key>@o<org>.ingest.sentry.io/<project>"

# 24-case regression suite
node src/run-benchmark.mjs --round round-2

# 40-page live suite (capture once to a local gitignored folder, then replay)
node src/build-live-dataset.mjs --csv <your-evidence.csv> --out-dir .live-snapshots --seed 20261226 --count 40
node src/run-live-benchmark.mjs --round live-2

# Export sanitized summaries into results/
node src/export-results.mjs
```

See `docs/trace-findings.md` for the full trace analysis. The untouched pre-fix agent is in `baseline/`; add `--baseline` to either benchmark command to run it. A 73-second replay of one failing and one fixed case is in `media/demo.mp4`.

## License and Disclosure

MIT License (see `LICENSE`). Both the codebase and documentation were authored with AI assistance under the repository owner's authorization and responsibility.

The fixtures in `fixtures/` are short test excerpts (98 to 273 characters of HTML) that quote or paraphrase public pages. Some were changed on purpose to be wrong, so do not use them as facts about the named services.
