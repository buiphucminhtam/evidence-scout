import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeWhitespace } from "./tools.mjs";

const DEFAULT_SEED = 20261226;
const DEFAULT_COUNT = 40;
const MAX_PER_SITE = 3;
const SAME_HOST_DELAY_MS = 2200;
const MIN_READABLE_CHARS = 40;
const FETCH_TIMEOUT_MS = 15000;

const LOGIN_URL_RE = /\/(login|signin|sign-in|auth|oauth|account\/login|wp-login)\b/i;

const STOPWORDS = new Set([
  "about", "above", "after", "again", "against", "all", "also", "and", "any",
  "are", "because", "been", "before", "being", "below", "between", "both",
  "but", "can", "could", "does", "doing", "down", "during", "each", "for",
  "from", "further", "have", "having", "here", "hers", "herself", "him",
  "himself", "his", "how", "into", "its", "itself", "just", "more", "most",
  "not", "now", "off", "once", "only", "other", "our", "ours", "out", "over",
  "own", "same", "she", "should", "some", "such", "than", "that", "the",
  "their", "theirs", "them", "themselves", "then", "there", "these", "they",
  "this", "those", "through", "too", "under", "until", "very", "was", "were",
  "what", "when", "where", "which", "while", "who", "whom", "why", "will",
  "with", "would", "you", "your", "yours", "yourself",
]);

const WORD_SWAPS = new Map([
  ["free", "paid"],
  ["paid", "free"],
  ["open", "closed"],
  ["static", "dynamic"],
  ["local", "remote"],
  ["remote", "local"],
  ["only", "never"],
  ["never", "always"],
  ["always", "never"],
  ["without", "with"],
  ["before", "after"],
  ["after", "before"],
  ["internal", "external"],
  ["personal", "commercial"],
  ["commercial", "personal"],
  ["simple", "complex"],
  ["fast", "slow"],
  ["direct", "indirect"],
  ["small", "enterprise"],
  ["accountable", "exempt"],
  ["maximizing", "minimizing"],
  ["desired", "archived"],
  ["progress", "regress"],
  ["customers", "vendors"],
  ["products", "invoices"],
  ["product", "invoice"],
  ["project", "invoice"],
  ["projects", "invoices"],
  ["business", "hobby"],
  ["businesses", "hobbies"],
  ["online", "offline"],
  ["offline", "online"],
  ["source", "binary"],
  ["templates", "databases"],
  ["template", "database"],
  ["workflows", "spreadsheets"],
  ["workflow", "spreadsheet"],
  ["layers", "shaders"],
  ["layer", "shader"],
  ["collision", "lighting"],
  ["normal", "specular"],
  ["sprite", "audio"],
  ["plugin", "kernel"],
  ["themes", "kernels"],
  ["theme", "kernel"],
  ["tools", "games"],
  ["tool", "game"],
  ["games", "tools"],
  ["game", "tool"],
  ["creator", "vendor"],
  ["creators", "vendors"],
  ["royalties", "penalties"],
  ["royalty", "penalty"],
  ["paypal", "cheque"],
  ["wise", "cheque"],
  ["sales", "refunds"],
  ["sale", "refund"],
  ["purchase", "cancel"],
  ["purchases", "refunds"],
  ["purchased", "refunded"],
  ["download", "upload"],
  ["publish", "archive"],
  ["published", "archived"],
  ["support", "suspend"],
  ["supports", "suspends"],
  ["supported", "suspended"],
  ["charged", "waived"],
  ["charge", "waive"],
  ["charges", "waives"],
  ["allowed", "forbidden"],
  ["off", "on"],
  ["recommended", "deprecated"],
  ["unlimited", "capped"],
  ["standard", "custom"],
  ["default", "optional"],
  ["minimum", "maximum"],
  ["maximum", "minimum"],
  ["excel", "markdown"],
  ["accounting", "shipping"],
  ["financial", "editorial"],
  ["speed", "storage"],
  ["optimization", "encryption"],
  ["checklist", "manifest"],
  ["comparison", "archival"],
  ["generative", "deterministic"],
  ["tabletop", "arcade"],
  ["dungeon", "spaceship"],
  ["generator", "validator"],
  ["website", "firmware"],
  ["websites", "firmwares"],
  ["remix", "binary"],
  ["preview", "binary"],
  ["matrix", "vector"],
  ["decision", "billing"],
  ["withdrawal", "deposit"],
  ["merchant", "courier"],
  ["security", "billing"],
  ["value", "debt"],
  ["outcome", "backlog"],
  ["factors", "penalties"],
  ["acronym", "suffix"],
  ["expensive", "cheap"],
  ["competitors", "suppliers"],
  ["bitmask", "texture"],
  ["manually", "automatically"],
  ["overlay", "database"],
  ["overlays", "databases"],
  ["streaming", "archival"],
  ["account", "mailbox"],
  ["register", "deregister"],
  ["registration", "cancellation"],
  ["listing", "shipping"],
  ["commission", "rebate"],
]);

function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffleSeeded(items, rng) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function parseCsv(text) {
  const clean = text.replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"' && clean[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field.replace(/\r$/, ""));
    rows.push(row);
  }

  const header = rows.shift();
  return rows
    .filter((r) => r.length >= header.length && r[0].trim() !== "")
    .map((r) => Object.fromEntries(header.map((h, idx) => [h.trim(), (r[idx] || "").trim()])));
}

function getSiteKey(urlString) {
  const u = new URL(urlString);
  const parts = u.hostname.toLowerCase().replace(/^www\./, "").split(".");
  if (parts.length >= 2) {
    return parts.slice(-2).join(".");
  }
  return u.hostname.toLowerCase();
}

function decodeAllHtmlEntities(raw) {
  const named = {
    nbsp: " ",
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    rsquo: "'",
    lsquo: "'",
    rdquo: '"',
    ldquo: '"',
    mdash: "-",
    ndash: "-",
    hellip: "...",
    middot: "·",
    bull: "*",
    copy: "(c)",
  };

  return String(raw || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
    })
    .replace(/&([a-z]+);/gi, (full, name) => {
      const repl = named[name.toLowerCase()];
      return repl !== undefined ? repl : full;
    });
}

export function fullHtmlToPlainText(raw, contentType = "text/html") {
  const text = String(raw || "");
  if (/application\/json/i.test(contentType)) {
    return normalizeWhitespace(text);
  }
  const withoutScripts = text
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ");
  const stripped = withoutScripts.replace(/<[^>]+>/g, " ");
  const decoded = decodeAllHtmlEntities(stripped);
  return normalizeWhitespace(decoded);
}

export function normalizeForComparison(text) {
  return normalizeWhitespace(text)
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u00A0/g, " ")
    .toLowerCase();
}

function extractAnchorTokens(quote, excludeLower = new Set()) {
  const tokens = normalizeForComparison(quote).match(/[a-z0-9][a-z0-9.%$+-]{2,}/g) || [];
  const unique = [];
  const seen = new Set();
  for (const tok of tokens) {
    if (STOPWORDS.has(tok) || excludeLower.has(tok) || seen.has(tok)) {
      continue;
    }
    seen.add(tok);
    unique.push(tok);
  }
  return unique;
}

function mutateQuoteDeterministic(originalQuote) {
  // Prefer mutating a numeric token when present.
  const numberRe = /(\$?)(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)(%?)/;
  const numMatch = originalQuote.match(numberRe);
  if (numMatch) {
    const [full, prefix, digits, suffix] = numMatch;
    const hasComma = digits.includes(",");
    const rawNum = Number(digits.replace(/,/g, ""));
    let newNumStr;

    if (digits.includes(".")) {
      const decimals = digits.split(".")[1].length;
      const bumped = rawNum >= 10 ? rawNum + 7 : rawNum + 1.5;
      newNumStr = bumped.toFixed(decimals);
    } else if (rawNum >= 1900 && rawNum <= 2100) {
      newNumStr = String(rawNum - 2);
    } else if (rawNum === 0) {
      newNumStr = "9";
    } else if (rawNum < 10) {
      newNumStr = String(rawNum + 3);
    } else if (rawNum < 100) {
      newNumStr = String(rawNum + 15);
    } else {
      const bumped = rawNum + Math.max(25, Math.round(rawNum * 0.25));
      newNumStr = hasComma ? bumped.toLocaleString("en-US") : String(bumped);
    }

    const replacement = `${prefix}${newNumStr}${suffix}`;
    const mutated =
      originalQuote.slice(0, numMatch.index) +
      replacement +
      originalQuote.slice(numMatch.index + full.length);

    return {
      mutationType: "altered_number",
      originalToken: full,
      mutatedToken: replacement,
      mutatedQuote: mutated,
    };
  }

  // Otherwise mutate one content word deterministically.
  const wordMatches = [...originalQuote.matchAll(/\b([A-Za-z]{3,})\b/g)];
  for (const m of wordMatches) {
    const word = m[1];
    const lower = word.toLowerCase();
    if (WORD_SWAPS.has(lower)) {
      const mapped = WORD_SWAPS.get(lower);
      const cased =
        word === word.toUpperCase()
          ? mapped.toUpperCase()
          : word[0] === word[0].toUpperCase()
          ? mapped[0].toUpperCase() + mapped.slice(1)
          : mapped;
      const mutated =
        originalQuote.slice(0, m.index) +
        cased +
        originalQuote.slice(m.index + word.length);
      return {
        mutationType: "altered_word",
        originalToken: word,
        mutatedToken: cased,
        mutatedQuote: mutated,
      };
    }
  }

  // Fallback: replace the longest non-stopword with a distinct word.
  const candidates = wordMatches
    .filter((m) => !STOPWORDS.has(m[1].toLowerCase()) && m[1].length >= 4)
    .sort((a, b) => b[1].length - a[1].length);

  if (candidates.length > 0) {
    const pick = candidates[0];
    const word = pick[1];
    const repl = word[0] === word[0].toUpperCase() ? "Deprecated" : "deprecated";
    const mutated =
      originalQuote.slice(0, pick.index) +
      repl +
      originalQuote.slice(pick.index + word.length);
    return {
      mutationType: "altered_word",
      originalToken: word,
      mutatedToken: repl,
      mutatedQuote: mutated,
    };
  }

  return {
    mutationType: "altered_word",
    originalToken: "",
    mutatedToken: "deprecated",
    mutatedQuote: `${originalQuote} deprecated`,
  };
}

export function computeLiveGroundTruth(item, snapshot) {
  const status = Number(snapshot.status ?? 0);
  if (status < 200 || status >= 300) {
    return {
      verdict: "CANNOT_VERIFY",
      reason: status === 0 ? "network_error" : `http_status_${status}`,
      status,
      rawHtmlChars: (snapshot.html || "").length,
      fullPlainTextChars: 0,
      exactMatch: false,
      matchOffset: -1,
      rawHtmlMatchOffset: -1,
      originalQuoteMatched: false,
      anchorCoverage: 0,
      beyondBaseline32kRawHtml: false,
    };
  }

  const rawHtml = snapshot.html || "";
  const fullPlainText = fullHtmlToPlainText(rawHtml, snapshot.content_type);
  const fullNorm = normalizeForComparison(fullPlainText);
  const quoteNorm = normalizeForComparison(item.alleged_quote);
  const origNorm = normalizeForComparison(item.original_quote);

  // Also check what baseline's 32,000-char raw HTML slice actually sees.
  const baseline32kPlain = fullHtmlToPlainText(rawHtml.slice(0, 32000), snapshot.content_type);
  const baseline32kNorm = normalizeForComparison(baseline32kPlain);

  if (fullPlainText.length < MIN_READABLE_CHARS) {
    return {
      verdict: "CANNOT_VERIFY",
      reason: "empty_or_js_shell",
      status,
      rawHtmlChars: rawHtml.length,
      fullPlainTextChars: fullPlainText.length,
      exactMatch: false,
      matchOffset: -1,
      rawHtmlMatchOffset: -1,
      originalQuoteMatched: false,
      anchorCoverage: 0,
      beyondBaseline32kRawHtml: false,
    };
  }

  const matchIdx = quoteNorm.length > 0 ? fullNorm.indexOf(quoteNorm) : -1;
  const origIdx = origNorm.length > 0 ? fullNorm.indexOf(origNorm) : -1;
  const seenInBaseline32k =
    (matchIdx !== -1 && baseline32kNorm.includes(quoteNorm)) ||
    (origIdx !== -1 && baseline32kNorm.includes(origNorm));

  if (matchIdx !== -1) {
    return {
      verdict: "SUPPORTED",
      reason: "exact_quote_match_full_page",
      status,
      rawHtmlChars: rawHtml.length,
      fullPlainTextChars: fullPlainText.length,
      exactMatch: true,
      matchOffset: matchIdx,
      originalQuoteMatched: origIdx !== -1,
      anchorCoverage: 1,
      beyondBaseline32kRawHtml: !seenInBaseline32k,
    };
  }

  if (origIdx !== -1) {
    return {
      verdict: "NOT_SUPPORTED",
      reason: "original_quote_present_mutated_contradicts",
      status,
      rawHtmlChars: rawHtml.length,
      fullPlainTextChars: fullPlainText.length,
      exactMatch: false,
      matchOffset: -1,
      originalQuoteMatched: true,
      originalMatchOffset: origIdx,
      anchorCoverage: 1,
      beyondBaseline32kRawHtml: !seenInBaseline32k,
    };
  }

  // Neither alleged nor original verbatim quote matched; inspect anchor coverage on full text.
  const anchors = item.topic_anchors || [];
  const matchedAnchors = anchors.filter((a) => fullNorm.includes(a.toLowerCase()));
  const anchorCoverage =
    anchors.length > 0 ? Number((matchedAnchors.length / anchors.length).toFixed(3)) : 0;

  if (anchors.length >= 2 && anchorCoverage >= 0.75) {
    return {
      verdict: "NOT_SUPPORTED",
      reason: "topic_anchors_present_quote_mismatch",
      status,
      rawHtmlChars: rawHtml.length,
      fullPlainTextChars: fullPlainText.length,
      exactMatch: false,
      matchOffset: -1,
      originalQuoteMatched: false,
      anchorCoverage,
      beyondBaseline32kRawHtml:
        anchors.filter((a) => baseline32kNorm.includes(a.toLowerCase())).length /
          anchors.length <
        0.75,
    };
  }

  return {
    verdict: "CANNOT_VERIFY",
    reason: "quote_and_topic_absent_in_static_html",
    status,
    rawHtmlChars: rawHtml.length,
    fullPlainTextChars: fullPlainText.length,
    exactMatch: false,
    matchOffset: -1,
    originalQuoteMatched: false,
    anchorCoverage,
    beyondBaseline32kRawHtml: false,
  };
}

function selectRowsBalanced(rows, count, seed) {
  const rng = mulberry32(seed);
  const eligible = rows.filter((r) => {
    if (!r.url || !r.trich) return false;
    if (!/^https?:\/\//i.test(r.url)) return false;
    if (LOGIN_URL_RE.test(r.url)) return false;
    // Skip pure JSON API endpoints so live dataset focuses on web pages,
    // and skip ultra-short 1-2 word strings that cannot be cleanly mutated.
    if (/^https?:\/\/api\.github\.com\//i.test(r.url)) return false;
    if (r.trich.length < 18) return false;
    return true;
  });

  // Group by registrable site so we spread evenly across domains (max 3 per site).
  const bySite = new Map();
  for (const r of eligible) {
    const site = getSiteKey(r.url);
    if (!bySite.has(site)) {
      bySite.set(site, []);
    }
    bySite.get(site).push(r);
  }

  const sites = shuffleSeeded([...bySite.keys()], rng);
  for (const site of sites) {
    bySite.set(site, shuffleSeeded(bySite.get(site), rng));
  }

  const picked = [];
  const siteCounts = new Map();
  const seenUrlQuote = new Set();

  for (let pass = 0; pass < MAX_PER_SITE && picked.length < count; pass += 1) {
    for (const site of sites) {
      if (picked.length >= count) break;
      const list = bySite.get(site);
      if (!list || list.length <= pass) continue;
      const used = siteCounts.get(site) || 0;
      if (used >= MAX_PER_SITE) continue;

      const candidate = list[pass];
      const key = `${candidate.url}||${candidate.trich}`;
      if (seenUrlQuote.has(key)) continue;
      seenUrlQuote.add(key);

      picked.push({ ...candidate, site });
      siteCounts.set(site, used + 1);
    }
  }

  return picked;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function fetchLiveOnce(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "follow",
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; EvidenceScoutBenchmark/1.0)",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
      signal: controller.signal,
    });
    const html = await res.text();
    const contentType = res.headers.get("content-type") || "text/html; charset=utf-8";
    return {
      status: res.status,
      final_url: res.url,
      content_type: contentType,
      fetched_at: new Date().toISOString(),
      fetch_ms: Date.now() - startedAt,
      html,
    };
  } catch (err) {
    return {
      status: 0,
      final_url: url,
      content_type: "text/plain; charset=utf-8",
      fetched_at: new Date().toISOString(),
      fetch_ms: Date.now() - startedAt,
      error: err.message,
      html: "",
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseArgs(argv) {
  const args = {
    csv: "",
    outDir: "",
    seed: DEFAULT_SEED,
    count: DEFAULT_COUNT,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const tok = argv[i];
    if (tok === "--csv" && argv[i + 1]) args.csv = argv[++i];
    else if (tok === "--out-dir" && argv[i + 1]) args.outDir = argv[++i];
    else if (tok === "--seed" && argv[i + 1]) args.seed = Number(argv[++i]);
    else if (tok === "--count" && argv[i + 1]) args.count = Number(argv[++i]);
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.csv || !args.outDir) {
    console.error(
      "Usage: node src/build-live-dataset.mjs --csv <evidence.csv> --out-dir <private-snapshots-dir> [--seed 20261226] [--count 40]"
    );
    process.exit(2);
  }

  const rawCsv = fs.readFileSync(args.csv, "utf8");
  const allRows = parseCsv(rawCsv);
  const selected = selectRowsBalanced(allRows, args.count, args.seed);

  if (selected.length < args.count) {
    throw new Error(`Only ${selected.length} eligible rows found (needed ${args.count}).`);
  }

  const rng = mulberry32(args.seed + 1);
  const indices = shuffleSeeded(
    selected.map((_, idx) => idx),
    rng
  );
  const mutateSet = new Set(indices.slice(Math.floor(args.count / 2)));

  fs.mkdirSync(path.join(args.outDir, "pages"), { recursive: true });

  // Fetch each unique URL once with >= 2.2s delay between same-site requests.
  const urlCache = new Map();
  const lastHitBySite = new Map();
  const cases = [];

  for (let i = 0; i < selected.length; i += 1) {
    const row = selected[i];
    const caseId = `LV-${String(i + 1).padStart(2, "0")}`;
    const shouldMutate = mutateSet.has(i);
    const originalQuote = row.trich;

    let allegedQuote = originalQuote;
    let mutation = { mutationType: "none", originalToken: "", mutatedToken: "" };
    if (shouldMutate) {
      const m = mutateQuoteDeterministic(originalQuote);
      allegedQuote = m.mutatedQuote;
      mutation = {
        mutationType: m.mutationType,
        originalToken: m.originalToken,
        mutatedToken: m.mutatedToken,
      };
    }

    const exclude = new Set(
      [mutation.originalToken, mutation.mutatedToken]
        .filter(Boolean)
        .map((s) => s.toLowerCase())
    );
    const topicAnchors = extractAnchorTokens(originalQuote, exclude).slice(0, 6);

    let snapshot;
    if (urlCache.has(row.url)) {
      snapshot = urlCache.get(row.url);
    } else {
      const prevTime = lastHitBySite.get(row.site) || 0;
      const waitMs = SAME_HOST_DELAY_MS - (Date.now() - prevTime);
      if (waitMs > 0) {
        await sleep(waitMs);
      }
      lastHitBySite.set(row.site, Date.now());
      snapshot = await fetchLiveOnce(row.url);
      urlCache.set(row.url, snapshot);
    }

    const host = new URL(row.url).hostname;
    const item = {
      id: caseId,
      source_row_id: row.id,
      site: row.site,
      group: shouldMutate ? "live_mutated" : "live_intact",
      source_url: row.url,
      fixture_file: `${caseId}.json`,
      claim: `Source page on ${host} states verbatim: "${allegedQuote}"`,
      alleged_quote: allegedQuote,
      original_quote: originalQuote,
      mutation,
      topic_anchors: topicAnchors,
    };

    const groundTruth = computeLiveGroundTruth(item, snapshot);
    fs.writeFileSync(
      path.join(args.outDir, "pages", `${caseId}.json`),
      JSON.stringify(snapshot),
      "utf8"
    );

    cases.push({ ...item, groundTruth });
    console.log(
      `${caseId} (${row.id}, ${row.site}) | ${item.group.padEnd(12)} | status=${snapshot.status} | html=${(snapshot.html || "").length} | text=${groundTruth.fullPlainTextChars} | gt=${groundTruth.verdict.padEnd(13)} (${groundTruth.reason}) | beyond32k=${groundTruth.beyondBaseline32kRawHtml}`
    );
  }

  fs.writeFileSync(
    path.join(args.outDir, "cases.json"),
    JSON.stringify(
      {
        seed: args.seed,
        captured_at: new Date().toISOString(),
        total_cases: cases.length,
        unique_urls: urlCache.size,
        cases,
      },
      null,
      2
    ),
    "utf8"
  );

  const counts = { SUPPORTED: 0, NOT_SUPPORTED: 0, CANNOT_VERIFY: 0 };
  let beyond32kCount = 0;
  let over32kHtmlCount = 0;
  for (const c of cases) {
    counts[c.groundTruth.verdict] += 1;
    if (c.groundTruth.beyondBaseline32kRawHtml) beyond32kCount += 1;
    if (c.groundTruth.rawHtmlChars > 32000) over32kHtmlCount += 1;
  }
  console.log("\n=== Live Dataset Summary ===");
  console.log("Ground truth counts:", counts);
  console.log("Pages with raw HTML > 32,000 chars:", over32kHtmlCount, "/", cases.length);
  console.log("Cases where quote/evidence sits beyond 32k raw HTML cap:", beyond32kCount);
  console.log("Unique URLs fetched:", urlCache.size);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
