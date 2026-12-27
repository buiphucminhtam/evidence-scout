const MAX_BODY_CHARS = 32000;
const DEFAULT_FETCH_TIMEOUT_MS = 10000;

export const VALID_VERDICTS = new Set([
  "SUPPORTED",
  "NOT_SUPPORTED",
  "CANNOT_VERIFY",
]);

export function htmlToPlainText(raw) {
  const withoutScripts = String(raw || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ");

  const decoded = withoutScripts
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");

  return normalizeWhitespace(decoded);
}

export function normalizeWhitespace(text) {
  return String(text || "")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "fetch_page",
      description:
        "Fetch a web page over HTTP, extract visible plain text, and store it in the session buffer for quote verification.",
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
        "Search the previously fetched page text for a verbatim quote (whitespace and curly-quote normalized, case-insensitive).",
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
              "SUPPORTED if the verbatim quote was confirmed on the page, NOT_SUPPORTED if the page covers the topic with different facts or numbers, CANNOT_VERIFY if the page failed to load, was empty, or does not cover the claim.",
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
} = {}) {
  const pages = new Map();
  const audit = {
    fetchedUrls: [],
    lastFetchStatus: null,
    lastFetchOk: false,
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

      const body = (await res.text()).slice(0, MAX_BODY_CHARS);
      const plainText = htmlToPlainText(body);
      audit.fetchedUrls.push(url);
      audit.lastFetchStatus = res.status;
      audit.lastFetchOk = res.ok;

      if (!res.ok) {
        pages.set(url, { status: res.status, ok: false, plainText: "" });
        return {
          ok: false,
          url,
          status: res.status,
          text_length: 0,
          text: "",
          error: `HTTP ${res.status}`,
          _sentryError: {
            type: `HttpStatus${res.status}`,
            message: `fetch_page failed with HTTP ${res.status}`,
          },
        };
      }

      pages.set(url, { status: res.status, ok: true, plainText });
      return {
        ok: true,
        url,
        status: res.status,
        text_length: plainText.length,
        text: plainText,
      };
    } catch (error) {
      audit.fetchedUrls.push(url);
      audit.lastFetchStatus = 0;
      audit.lastFetchOk = false;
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
        error: "Fetched page has no readable text.",
      };
    }

    const needle = normalizeWhitespace(quote);
    const haystack = record.plainText;
    const idx = haystack.toLowerCase().indexOf(needle.toLowerCase());

    if (idx !== -1) {
      const matched = haystack.slice(idx, idx + needle.length);
      audit.findQuoteVerified = true;
      audit.verifiedQuote = matched;
      return {
        found: true,
        url,
        match_offset: idx,
        matched_quote: matched,
      };
    }

    return {
      found: false,
      url,
      match_offset: -1,
      searched_quote: needle,
      page_excerpt: haystack.slice(0, 400),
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
