const MAX_BODY_CHARS = 4_000_000;
const MAX_PREVIEW_CHARS = 1200;
const CLOSEST_EXCERPT_CHARS = 460;
const MIN_READABLE_CHARS = 40;
const DEFAULT_FETCH_TIMEOUT_MS = 10000;

export const VALID_VERDICTS = new Set([
  "SUPPORTED",
  "NOT_SUPPORTED",
  "CANNOT_VERIFY",
]);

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

const NAMED_ENTITIES = {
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
  times: "x",
  copy: "(c)",
};

function decodeHtmlEntities(text) {
  return String(text || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#([0-9]+);/g, (_, dec) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : " ";
    })
    .replace(/&([a-z]+);/gi, (full, name) => {
      const repl = NAMED_ENTITIES[name.toLowerCase()];
      return repl !== undefined ? repl : full;
    });
}

export function htmlToPlainText(raw) {
  const withoutHidden = String(raw || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<svg[\s\S]*?<\/svg>/gi, " ")
    .replace(/<template[\s\S]*?<\/template>/gi, " ")
    // Strip unclosed trailing script/style blocks if raw HTML exceeded the cap.
    .replace(/<(script|style|noscript|svg|template)\b[\s\S]*$/gi, " ");

  const stripped = withoutHidden.replace(/<[^>]+>/g, " ");
  const decoded = decodeHtmlEntities(stripped);
  return normalizeWhitespace(decoded);
}

export function normalizeWhitespace(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\u00A0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeForMatch(text) {
  // 1-to-1 character normalization so match offsets align with plainText.
  return normalizeWhitespace(text)
    .replace(/[\u2013\u2014]/g, "-")
    .toLowerCase();
}

function extractQuoteTerms(quote) {
  const rawTokens = normalizeForMatch(quote).match(/[a-z0-9$%][a-z0-9.%$+-]{1,}/g) || [];
  const terms = [];
  const seen = new Set();
  for (const tok of rawTokens) {
    const isNumeric = /\d/.test(tok);
    if (!isNumeric && (tok.length < 3 || STOPWORDS.has(tok))) {
      continue;
    }
    if (!seen.has(tok)) {
      seen.add(tok);
      terms.push(tok);
    }
  }
  return terms;
}

function findBestPassage(haystack, haystackLower, terms) {
  if (!haystack) {
    return {
      matchedTerms: [],
      missingTerms: terms,
      excerpt: "",
      bestOffset: 0,
    };
  }

  const matchedTerms = [];
  const missingTerms = [];
  const termPositions = new Map();

  for (const term of terms) {
    const positions = [];
    let pos = haystackLower.indexOf(term);
    while (pos !== -1 && positions.length < 25) {
      positions.push(pos);
      pos = haystackLower.indexOf(term, pos + term.length);
    }
    if (positions.length > 0) {
      matchedTerms.push(term);
      termPositions.set(term, positions);
    } else {
      missingTerms.push(term);
    }
  }

  if (matchedTerms.length === 0) {
    return {
      matchedTerms,
      missingTerms,
      excerpt: haystack.slice(0, CLOSEST_EXCERPT_CHARS),
      bestOffset: 0,
    };
  }

  // Pick the window containing the highest count of distinct matched terms.
  const candidateStarts = [];
  for (const positions of termPositions.values()) {
    for (const p of positions) {
      candidateStarts.push(Math.max(0, p - 120));
    }
  }

  let bestScore = -1;
  let bestStart = 0;
  for (const start of candidateStarts) {
    const end = Math.min(haystackLower.length, start + CLOSEST_EXCERPT_CHARS);
    const windowStr = haystackLower.slice(start, end);
    let distinctHits = 0;
    for (const term of matchedTerms) {
      if (windowStr.includes(term)) {
        distinctHits += 1;
      }
    }
    if (distinctHits > bestScore) {
      bestScore = distinctHits;
      bestStart = start;
    }
  }

  const excerpt = haystack.slice(bestStart, bestStart + CLOSEST_EXCERPT_CHARS);
  return {
    matchedTerms,
    missingTerms,
    excerpt,
    bestOffset: bestStart,
  };
}

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "fetch_page",
      description:
        "Fetch a web page over HTTP, extract visible plain text from the full page into the session buffer, and return a bounded preview plus read-completeness metadata.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The HTTP or HTTPS URL to fetch.",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "find_quote",
      description:
        "Search the entire buffered page text for a verbatim quote (whitespace, curly-quote, and dash normalized, case-insensitive). On miss, returns term-overlap counts and the closest matching passage from anywhere on the page.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "The exact URL passed to fetch_page.",
          },
          quote: {
            type: "string",
            description: "The verbatim quote string to verify against the fetched page.",
          },
        },
        required: ["url", "quote"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "report_verdict",
      description:
        "Submit the final verification verdict for the claim and stop the agent loop.",
      parameters: {
        type: "object",
        properties: {
          verdict: {
            type: "string",
            enum: ["SUPPORTED", "NOT_SUPPORTED", "CANNOT_VERIFY"],
            description:
              "SUPPORTED if find_quote confirmed the verbatim quote; NOT_SUPPORTED if the full page was read and covers the same specific subject/claim with conflicting facts or numbers; CANNOT_VERIFY if fetch failed, page is empty/JS-shell, page was truncated before full read, or the page does not discuss the claimed subject.",
          },
          matched_quote: {
            type: "string",
            description: "Exact quote observed on the page, or empty string if none.",
          },
          reason: {
            type: "string",
            description: "Short explanation referencing tool results.",
          },
        },
        required: ["verdict", "matched_quote", "reason"],
      },
    },
  },
];

export const TOOL_DESCRIPTIONS_FOR_SENTRY = TOOL_DEFINITIONS.map((t) => ({
  name: t.function.name,
  description: t.function.description,
}));

export function createToolSession({
  fetchImpl = fetch,
  fetchTimeoutMs = DEFAULT_FETCH_TIMEOUT_MS,
  maxBodyChars = MAX_BODY_CHARS,
} = {}) {
  const pages = new Map();
  const audit = {
    fetchedUrls: [],
    lastFetchStatus: null,
    lastFetchOk: false,
    lastRawHtmlChars: 0,
    lastFullTextChars: 0,
    lastPageTruncated: false,
    lastPageFullyRead: false,
    findQuoteCalls: 0,
    findQuoteVerified: false,
    verifiedQuote: "",
    reportedVerdict: null,
    reportedQuote: "",
    reportedReason: "",
  };

  async function fetchPage({ url }) {
    if (!url || typeof url !== "string") {
      const err = new Error("fetch_page requires a non-empty url string.");
      err.name = "InvalidToolArgumentsError";
      throw err;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), fetchTimeoutMs);

    try {
      const res = await fetchImpl(url, {
        method: "GET",
        headers: { "User-Agent": "EvidenceScout/1.0" },
        signal: controller.signal,
      });

      const fullRawBody = await res.text();
      const rawHtmlChars = fullRawBody.length;
      const truncated = rawHtmlChars > maxBodyChars;
      const body = truncated ? fullRawBody.slice(0, maxBodyChars) : fullRawBody;
      const plainText = htmlToPlainText(body);
      const pageFullyRead = res.ok && !truncated;
      const readable = res.ok && plainText.length >= MIN_READABLE_CHARS;

      audit.fetchedUrls.push(url);
      audit.lastFetchStatus = res.status;
      audit.lastFetchOk = res.ok;
      audit.lastRawHtmlChars = rawHtmlChars;
      audit.lastFullTextChars = plainText.length;
      audit.lastPageTruncated = truncated;
      audit.lastPageFullyRead = pageFullyRead;

      if (!res.ok) {
        pages.set(url, {
          status: res.status,
          ok: false,
          plainText: "",
          rawHtmlChars,
          truncated: false,
          pageFullyRead: false,
        });
        return {
          ok: false,
          url,
          status: res.status,
          raw_html_chars: rawHtmlChars,
          text_length: 0,
          preview_chars: 0,
          truncated: false,
          page_fully_read: false,
          readable: false,
          text: "",
          error: `HTTP ${res.status}`,
          _sentryError: {
            type: `HttpStatus${res.status}`,
            message: `fetch_page failed with HTTP ${res.status}`,
          },
        };
      }

      pages.set(url, {
        status: res.status,
        ok: true,
        plainText,
        rawHtmlChars,
        truncated,
        pageFullyRead,
      });

      const preview = plainText.slice(0, MAX_PREVIEW_CHARS);
      const result = {
        ok: true,
        url,
        status: res.status,
        raw_html_chars: rawHtmlChars,
        text_length: plainText.length,
        preview_chars: preview.length,
        truncated,
        page_fully_read: pageFullyRead,
        readable,
        text: preview,
      };

      if (!readable) {
        result.note =
          "Page has fewer than 40 readable characters (empty or JS-only shell). Skip find_quote and report CANNOT_VERIFY.";
      } else if (truncated) {
        result.note = `Raw HTML (${rawHtmlChars} chars) exceeded fetch cap (${maxBodyChars} chars). Full page was not read; if find_quote does not confirm the quote, report CANNOT_VERIFY.`;
      } else if (plainText.length > preview.length) {
        result.note = `Showing first ${preview.length} of ${plainText.length} buffered chars. Call find_quote to search the entire page.`;
      }

      return result;
    } catch (error) {
      audit.fetchedUrls.push(url);
      audit.lastFetchStatus = 0;
      audit.lastFetchOk = false;
      audit.lastPageTruncated = false;
      audit.lastPageFullyRead = false;
      const err = new Error(`fetch_page network error: ${error.message}`);
      err.name = error.name === "AbortError" ? "FetchTimeoutError" : "FetchNetworkError";
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }

  function findQuote({ url, quote }) {
    audit.findQuoteCalls += 1;

    if (!url || typeof url !== "string" || !quote || typeof quote !== "string") {
      const err = new Error("find_quote requires non-empty url and quote strings.");
      err.name = "InvalidToolArgumentsError";
      throw err;
    }

    const record = pages.get(url);
    if (!record) {
      return {
        found: false,
        url,
        error: "Page has not been fetched yet. Call fetch_page first.",
        _sentryError: {
          type: "PageNotFetchedError",
          message: "find_quote called before fetch_page",
        },
      };
    }
    if (!record.ok || record.plainText.length === 0) {
      return {
        found: false,
        url,
        status: record.status,
        page_fully_read: false,
        error: "Fetched page has no readable text.",
      };
    }

    const needleClean = normalizeWhitespace(quote);
    const needleNorm = normalizeForMatch(quote);
    const haystack = record.plainText;
    const haystackNorm = normalizeForMatch(haystack);
    const idx = needleNorm.length > 0 ? haystackNorm.indexOf(needleNorm) : -1;

    if (idx !== -1) {
      const matched = haystack.slice(idx, idx + needleNorm.length);
      audit.findQuoteVerified = true;
      audit.verifiedQuote = matched;
      return {
        found: true,
        url,
        match_offset: idx,
        matched_quote: matched,
        page_fully_read: record.pageFullyRead,
        searched_chars: haystack.length,
      };
    }

    const terms = extractQuoteTerms(needleClean);
    const best = findBestPassage(haystack, haystackNorm, terms);
    const termMatchRatio =
      terms.length > 0
        ? Number((best.matchedTerms.length / terms.length).toFixed(3))
        : 0;

    return {
      found: false,
      url,
      match_offset: -1,
      searched_quote: needleClean,
      searched_chars: haystack.length,
      page_fully_read: record.pageFullyRead,
      quote_terms_matched: best.matchedTerms.length,
      quote_terms_total: terms.length,
      term_match_ratio: termMatchRatio,
      matched_terms: best.matchedTerms.slice(0, 10),
      missing_terms: best.missingTerms.slice(0, 10),
      excerpt_offset: best.bestOffset,
      page_excerpt: best.excerpt,
    };
  }

  function reportVerdict({ verdict, matched_quote = "", reason = "" }) {
    const normalized = String(verdict || "").trim().toUpperCase();
    if (!VALID_VERDICTS.has(normalized)) {
      const err = new Error(
        `Invalid verdict "${verdict}". Expected SUPPORTED, NOT_SUPPORTED, or CANNOT_VERIFY.`
      );
      err.name = "InvalidVerdictError";
      throw err;
    }

    // Guard against denying a quote when the page was not fetched completely (LV-35 fix).
    if (normalized === "NOT_SUPPORTED" && !audit.lastPageFullyRead) {
      return {
        recorded: false,
        error:
          "Cannot report NOT_SUPPORTED because the full page was not read (fetch failed or truncated). Report CANNOT_VERIFY instead.",
        _sentryError: {
          type: "IncompletePageReadError",
          message: "report_verdict(NOT_SUPPORTED) rejected on unread or truncated page",
        },
      };
    }

    audit.reportedVerdict = normalized;
    audit.reportedQuote = String(matched_quote || "");
    audit.reportedReason = String(reason || "");

    return {
      recorded: true,
      verdict: normalized,
      matched_quote: audit.reportedQuote,
      reason: audit.reportedReason,
    };
  }

  async function executeTool(name, rawArgs) {
    let args = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        args = JSON.parse(rawArgs || "{}");
      } catch (parseErr) {
        const err = new Error(`Malformed JSON tool arguments: ${parseErr.message}`);
        err.name = "MalformedToolArgumentsError";
        throw err;
      }
    }
    if (!args || typeof args !== "object") {
      args = {};
    }

    if (name === "fetch_page") {
      return fetchPage(args);
    }
    if (name === "find_quote") {
      return findQuote(args);
    }
    if (name === "report_verdict") {
      return reportVerdict(args);
    }

    const err = new Error(`Unknown tool: ${name}`);
    err.name = "UnknownToolError";
    throw err;
  }

  return {
    executeTool,
    getAudit: () => ({ ...audit, fetchedUrls: [...audit.fetchedUrls] }),
  };
}
