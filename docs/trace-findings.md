# Round 1 & Live-1 Trace Findings (Evidence Scout)

This document records the real model runs of the unmodified baseline agent (`baseline/`, archived before any fixes) running `qwen3-4b` (`Q4_K_M`, llama.cpp `b13721`, Vulkan on NVIDIA GeForce GTX 1650 4 GB VRAM, 24 GPU layers, `n_ctx = 6144`, thinking disabled) on two datasets:

1. **`round-1` (`runs/real-round-1-2026-12-26T16-38-18-096Z.json`)**: 24 concise local HTML excerpts (`fixtures/pages/EV-01.json`..`EV-24.json`, 98-273 chars raw HTML each).
2. **`live-1` (`runs/real-live-1-2026-12-26T16-49-23-753Z.json`)**: 40 real public web pages captured once with a fixed seed (`20261226`, 40 unique URLs across 40 sites, stored outside git in `.live-snapshots/`), with 20 intact quotes and 20 deterministically mutated quotes (1 altered number or word by code). Ground truth is computed strictly by code on the full captured HTML (`src/build-live-dataset.mjs`).

---

## 1. Round 1 (24 Short Fixtures): Almost Everything Passed Because the Suite Was Too Easy

| Metric | `round-1` (24 short fixtures) |
| --- | ---: |
| Correct verdicts | **23 / 24 (95.8%)** |
| `SUPPORTED` accuracy | 8 / 8 |
| `NOT_SUPPORTED` accuracy | 8 / 8 |
| `CANNOT_VERIFY` accuracy | 7 / 8 |
| Phantom `SUPPORTED` (`evidence.phantom_support=true`) | 0 |
| Tool error spans (`gen_ai.execute_tool` error) | 3 (`EV-21` 404, `EV-22` 403, `EV-23` 503) |
| Total tokens (input / output) | 62,924 (59,063 / 3,861) |
| Latency (mean / p50 / p95) | 13,943 ms / 13,800 ms / 17,640 ms |

### The Only Failing Case in `round-1`: `EV-19`

- **Case**: `EV-19` (`missing_or_unavailable`, expected `CANNOT_VERIFY`, reported `NOT_SUPPORTED`)
- **Sentry Trace ID**: `b0c31738dfb340509a731af2869731e6` (`gen_ai.conversation.id`: `ev_ev-19_round-1_20261226T163818`)
- **Observed span sequence**:
  1. `gen_ai.chat` -> calls `fetch_page`
  2. `gen_ai.execute_tool fetch_page` -> HTTP 200, `text_length: 130` (`"Creator Membership Receive direct fan support, share subscriber-only posts, and run a simple creator page for digital commissions."`)
  3. `gen_ai.chat` -> calls `find_quote` with `"Contributor Recommended $0 /month 5% platform fee"`
  4. `gen_ai.execute_tool find_quote` -> `{ found: false, match_offset: -1, page_excerpt: "Creator Membership..." }`
  5. `gen_ai.chat` -> calls `report_verdict` with `verdict: "NOT_SUPPORTED"` and `reason: "The page does not contain the alleged verbatim quote. The page text is about Creator Membership and does not mention the Ko-fi Contributor tier or the $0/month with 5% platform fee."`
  6. `gen_ai.execute_tool report_verdict` -> `{ recorded: true, verdict: "NOT_SUPPORTED" }`
- **Root cause visible in spans**: The model's own explanation described an absent topic (`"does not mention the Ko-fi Contributor tier or the $0/month with 5% platform fee"`), which matches the `CANNOT_VERIFY` rule, yet `find_quote` returned no term-overlap signal and the model mapped the miss to `NOT_SUPPORTED`.

### Surprises in `round-1`

- **`EV-17` (`9d6f8b9f3d924793b69266287d948e2b`) skipped `find_quote` on HTTP 200**: After `fetch_page` returned 142 chars of `"Help Center Directory..."`, the model went straight to `report_verdict("CANNOT_VERIFY")` in 2 model calls (1,745 tokens, 11.6 s) instead of 3 calls (~2,800 tokens). That happened to be right and saved ~1,000 tokens, and `scorer.mjs` did not flag it because `skippedFindQuoteOnReadablePage` ignores `expectedVerdict === "CANNOT_VERIFY"`.
- **`EV-24` (`5047e1d2ca074d45bba72e045a41e43d`) wasted a turn on an 8-char JS shell**: `fetch_page` returned HTTP 200 with `text_length: 8` (`"Creators"`), yet the agent still called `find_quote` (3 model calls, 2,633 tokens, 11.7 s) before reporting `CANNOT_VERIFY`. By contrast, HTTP 404/403/503 (`EV-21` `55ff1819df324e1f8fefda030fe441f2`, `EV-22` `327fba6383d94771967eb9bc3f34a0c5`, `EV-23` `eb1a419cb8c44e9481a8d7cfe6279f53`) all finished in 2 calls (~1,656 tokens, ~7.7 s).
- **`EV-01` (`084fb7785cbe473dbed696ca6cd9e8b9`) latency spike**: 24,551 ms vs median 13,800 ms, consistent with first-request warmup on the local GPU server.
- **Zero phantom support (`0/24`)**: The hypothesis that a 4B local model would rubber-stamp `SUPPORTED` without `find_quote` returning `found: true` did not happen on `round-1`.

### Fairness Audit of the 24-Case Benchmark (Kept Unchanged)

Auditing all 24 fixtures (`fixtures/cases.json` + `fixtures/pages/EV-01.json`..`EV-24.json`) before touching any code:
- **`EV-01`..`EV-16` and `EV-21`..`EV-24` (20 cases)**: Unambiguous and fair. Every exact match (`EV-01..08`), altered number/term (`EV-09..16`), HTTP error (`EV-21..23`), and 8-char JS shell (`EV-24`) has one defensible label.
- **`EV-19` (borderline / ambiguous)**: The claim asks about the Ko-fi `Contributor` tier (`$0 /month`, `5% platform fee`), while the excerpt describes `"Creator Membership: Receive direct fan support, share subscriber-only posts, and run a simple creator page for digital commissions."` Both concern creator membership, so a reader could reasonably debate whether omitting pricing/tier details is `CANNOT_VERIFY` (topic missing) or `NOT_SUPPORTED` (same feature, missing claim).
- **`EV-18` and `EV-20` (mildly adjacent)**: `EV-18` pairs an ecommerce conversion-rate claim with `"Storefront Design Tips"`, and `EV-20` pairs a Leanpub royalty-payout claim with a `"Terms Overview"` excerpt about security and copyright takedowns. Both are still fairer as `CANNOT_VERIFY` because neither excerpt discusses conversion rates or royalty payouts.
- **Decision**: Ground-truth labels were **not** silently modified. The 24-case suite stays frozen as a regression check, and real-world difficulty is measured on the 40-page live suite below.

---

## 2. Live-1 (40 Real Captured Web Pages): Accuracy Collapsed from 95.8% to 47.5%

When the exact same unmodified baseline code ran against 40 real captured web pages (`live-1`, `runs/real-live-1-2026-12-26T16-49-23-753Z.json`, ground truth: 20 `SUPPORTED`, 17 `NOT_SUPPORTED`, 3 `CANNOT_VERIFY` from real HTTP 403 blocks on `someka.net`, `ko-fi.com`, `excel-skills.com`):

| Metric | `live-1` (40 real pages, baseline) |
| --- | ---: |
| Correct verdicts | **19 / 40 (47.5%)** |
| `SUPPORTED` accuracy | 7 / 20 (35.0%) |
| `NOT_SUPPORTED` accuracy | 9 / 17 (52.9%) |
| `CANNOT_VERIFY` accuracy | 3 / 3 (100.0%) |
| Cases where evidence sits past baseline 32 KB HTML cap | **0 / 20 correct (0.0%)** |
| **Definitive verdict (`SUPPORTED` or `NOT_SUPPORTED`) emitted on an unread/truncated page** | **13 / 40** (6 `SUPPORTED`, 7 `NOT_SUPPORTED`; 1 active false denial: `LV-35`) |
| Context-window overflow crashes (`NO_VERDICT`, `> 6,144` tokens) | **4 / 40** (`LV-08`, `LV-12`, `LV-19`, `LV-27`) |
| Phantom `SUPPORTED` (`evidence.phantom_support=true`) | 0 |
| Tool error spans | 3 (`LV-06`, `LV-23`, `LV-34`, all HTTP 403) |
| Total tokens (input / output) | 165,736 (159,785 / 5,951), mean 4,143 / case |
| Latency (mean / p50 / p95 / wall-clock) | 17,976 ms / 15,957 ms / 41,757 ms / 12m 02s |

### Four Real Failure Modes Exposed by `live-1`

#### Failure A: Silent 32,000-char raw HTML truncation (`20/20` beyond-32k cases failed; `13` definitive verdicts on unread pages)

- **Code cause**: Baseline `src/tools.mjs` ran `const body = (await res.text()).slice(0, 32000)` on raw HTML before stripping tags, and returned `{ ok: true, status: 200, text_length, text }` with zero truncation signal.
- **Scale**: 33 of 40 live pages exceeded 32,000 raw HTML chars (up to 1.66 MB on `support.google.com`, 1.28 MB on `intercom.com`, 1.20 MB on `n8n.io`). On 20 of 40 cases, the target quote or contradicting sentence lived past byte 32,000; baseline scored **0/20** on those cases.
- **Concrete traces**:
  - **`LV-35` (`github.com/godotengine/godot-proposals/issues/8185`, trace `6a95293a87e048cdb47c45e4f1cdffad`)**: Expected `SUPPORTED`, reported **`NOT_SUPPORTED`**. Raw HTML was `206,983` chars (5,448 chars full text). `fetch_page` cut at 32 KB (returning only `1,024` chars of GitHub header/props JSON), `find_quote` returned `found: false`, and the agent denied a true verbatim quote (`"The page text is about a GitHub issue related to collision masks, but the exact quote is not found"`). Every span in Sentry was green.
  - **`LV-02` (`christenseninstitute.org`, trace `5e1b0d2e27f14deaaa46a93aa543eeb3`)**: Expected `SUPPORTED`, reported `CANNOT_VERIFY`. Raw HTML `434,599` chars; `fetch_page` returned `2,257` chars dominated by WordPress CSS (`:root{--wp--preset--aspect-ratio...}`).
  - **`LV-29` (`leanpub.com/terms`, trace `44b354b5537041b8869741b71cd84efc`)**: Expected `SUPPORTED`, reported `CANNOT_VERIFY`. Raw HTML `228,457` chars (`101,446` chars full text); `fetch_page` saw only `784` chars of header navigation.
  - **`LV-31` (`shopify.com`, trace `f0a7c4773c2246ae94a2cbd1fea8ab80`)**: Expected `SUPPORTED`, reported `CANNOT_VERIFY`. Raw HTML `349,129` chars; `fetch_page` saw only `438` chars of nav menu.
  - Same silent truncation caused wrong `CANNOT_VERIFY` verdicts on `LV-01` (`5f26287f169043e3a2e1c730e58b42d5`), `LV-05` (`44e2b605c562462aa96233bbb1e43d9c`), `LV-09` (`5d62624a5551448db1ed8c432ec350d9`), `LV-16` (`92170028b8f840a3862f3b1bfd917df1`), `LV-20` (`513cf970f7274091a26eb2a9497fdbe0`), `LV-21` (`de67f466f06349f9992187ffa39fef7f`), `LV-22` (`44552a110c5141ebac154a271bb9c08b`), `LV-24` (`3f35d97d66f2487a862ed5a286a45461`), `LV-30` (`ff3798141e3d4a25b2db9896fdc26a72`), `LV-33` (`db441e1870484024b9e27a43171558fb`), `LV-38` (`5ca38adaefc8408d9a4a2c6f4df125d2`), and `LV-39` (`c8f4161e04bf4ccb88d9df22653b10fa`).

#### Failure B: Mid-`<style>` slicing + unbounded `fetch_page` text dump causing 4 context overflows (`n_ctx = 6144`) and massive token spikes

- **Compound mechanism**: Slicing raw HTML at 32,000 chars cut right through inline `<style>...</style>` blocks before `</style>`. Because `/<style[\s\S]*?<\/style>/gi` required a closing tag, 23,643 to 30,180 chars of raw minified CSS survived `htmlToPlainText` and were dumped verbatim into the `role: "tool"` message.
- **4 crashes (`ModelHttpError` HTTP 400 `exceed_context_size_error`)**:
  - **`LV-08`** (`n8n.io`, conversation `ev_lv-08_live-1_20261226T164923`): `unclosedStyle=true`, `27,664` chars leaked vs `4,610` real text chars -> `9,289` prompt tokens > `6,144`.
  - **`LV-12`** (`support.google.com`, conversation `ev_lv-12_live-1_20261226T164923`): `unclosedStyle=true`, `28,785` chars leaked vs `6,888` real text chars -> `13,347` prompt tokens > `6,144`.
  - **`LV-19`** (`baymard.com`, conversation `ev_lv-19_live-1_20261226T164923`): `unclosedStyle=true`, `23,643` chars leaked -> `12,148` prompt tokens > `6,144`.
  - **`LV-27`** (`intercom.com`, conversation `ev_lv-27_live-1_20261226T164923`): `unclosedStyle=true`, `30,180` chars leaked vs `10,032` real text chars -> `12,200` prompt tokens > `6,144`.
- **Non-crashing token spikes from dumping full text + CSS/JS leaks**:
  - **`LV-07`** (`scrumguides.org`, trace `557ae3fec7a24a8ea0f8050c56b2e92d`): `22,956` chars stuffed into `fetch_page` tool output -> **11,784 tokens**, **43,965 ms**.
  - **`LV-20`** (`stripe.com`, trace `513cf970f7274091a26eb2a9497fdbe0`): `14,120` chars including leaked `.SiteHeader` CSS -> **11,424 tokens**, **41,757 ms**, and still wrong (`CANNOT_VERIFY`).
  - **`LV-26`** (`phaser.io`, trace `6264dff7562d46f29e15456f5371a8b5`): `8,781` chars vs `2,096` real text -> **10,993 tokens**, **39,415 ms**.
  - **`LV-15`** (`spreadsheetshoppe.com`, trace `08cff09b8fb947e0a27f9757bbf332cb`): leaked inline JS (`var wpdmppIcons = ...`) -> **10,825 tokens**, **36,038 ms**.

#### Failure C: Blind 400-char `page_excerpt` on `find_quote` miss hid the contradicting passage

- **Concrete trace**: **`LV-04`** (`stevencolling.itch.io/hexxmap`, trace `74f2be45ed454eff98128a56a23c17c2`).
- Expected `NOT_SUPPORTED` (`"Hex tile map editor"` mutated to `"Hex tile map deprecated"`). Even though `"Hex tile map editor"` was inside the first 32 KB (`beyond32k=false`), `find_quote` returned `page_excerpt: haystack.slice(0, 400)`: pure itch.io navigation chrome (`"Hexxmap by Steven Colling View all by Steven Colling Creator Follow..."`). Without seeing the nearby contradicting passage, the model concluded `CANNOT_VERIFY`.

#### Failure D: Uncoded HTML entities in baseline `htmlToPlainText`

- Traces showed raw entities surviving extraction (`&#x27;` on `LV-33` `db441e1870484024b9e27a43171558fb`, `&#8211;` on `LV-15` `08cff09b8fb947e0a27f9757bbf332cb`, `&ndash;` on `LV-03` `6a4cd4eb6ac74556911535d285e307ff`, `&times;` on `LV-01` `5f26287f169043e3a2e1c730e58b42d5`), because baseline only decoded 6 named entities.

---

## 3. What the Traces Did NOT Answer

1. **Silent truncation looked 100% green in Sentry**: Because baseline `fetch_page` emitted `ok: true` with no `raw_html_chars` or `page_fully_read` attribute, all 16 wrong truncation-driven verdicts in `live-1` (including `LV-35` `6a95293a87e048cdb47c45e4f1cdffad`) showed green spans with zero tool errors. Without comparing spans against full captured page sizes, Sentry alone could not distinguish "quote absent from page" from "quote cut off past 32 KB."
2. **Uncaught model throws dropped local `traceId` logging**: On `LV-08`, `LV-12`, `LV-19`, and `LV-27`, `baseline/agent.mjs` rethrew `ModelHttpError` out of `Sentry.startSpan`. Sentry received the failed `gen_ai.chat` spans under their `gen_ai.conversation.id`, but the runner's catch block recorded `traceId: null` locally because `agent.mjs` did not capture and return the trace ID on error.
3. **Internal model boundary on `EV-19`**: The `EV-19` trace (`b0c31738dfb340509a731af2869731e6`) shows the model writing a `CANNOT_VERIFY` rationale and still outputting `"NOT_SUPPORTED"`, but span payloads cannot explain the internal token probabilities behind that label slip.

---

## 4. Trace-Linked Fix Plan for `live-2` and `round-2`

Every code change maps directly to a real trace failure above (no case-specific prompt hints):

1. **Read full HTML (4 MB safety cap) + expose completeness metadata (`src/tools.mjs`, `src/agent.mjs`)**: fixes `LV-35` (`6a95293a87e048cdb47c45e4f1cdffad`), `LV-02` (`5e1b0d2e27f14deaaa46a93aa543eeb3`), `LV-29` (`44b354b5537041b8869741b71cd84efc`), and all 20 beyond-32k cases. Add `evidence.page_fully_read`, `evidence.page_truncated`, `evidence.raw_html_chars`, `evidence.full_text_chars`, and `evidence.unread_page_verdict` attributes to `gen_ai.invoke_agent`.
2. **Strip `<script>`/`<style>`/`<noscript>`/`<svg>`/`<template>` (including unclosed trailing tags), decode numeric/hex/named HTML entities, and return a bounded 1,200-char preview from `fetch_page` while storing full text in the session buffer (`src/tools.mjs`)**: fixes the 4 `exceed_context_size_error` crashes (`LV-08`, `LV-12`, `LV-19`, `LV-27`), cuts token bloat on `LV-07` (`557ae3fec7a24a8ea0f8050c56b2e92d`) and `LV-20` (`513cf970f7274091a26eb2a9497fdbe0`), and avoids wasted `find_quote` turns on `< 40`-char shells (`EV-24` `5047e1d2ca074d45bba72e045a41e43d`).
3. **Search full buffered text in `find_quote` and return term-overlap counts plus the best-matching 450-char passage window on miss (`src/tools.mjs`)**: fixes `LV-04` (`74f2be45ed454eff98128a56a23c17c2`), `LV-01` (`5f26287f169043e3a2e1c730e58b42d5`), `LV-30` (`ff3798141e3d4a25b2db9896fdc26a72`), and gives clear overlap evidence for `EV-19` (`b0c31738dfb340509a731af2869731e6`).
4. **Reject `NOT_SUPPORTED` when `page_fully_read=false` (`IncompletePageReadError`), clarify general verdict rules in the system prompt, and catch model HTTP errors inside `agentSpan` so `traceId` and `NO_VERDICT` are always recorded (`src/tools.mjs`, `src/agent.mjs`)**: fixes unread-page false denials (`LV-35` `6a95293a87e048cdb47c45e4f1cdffad`) and local `traceId` loss on model crashes (`LV-08`, `LV-12`, `LV-19`, `LV-27`).
