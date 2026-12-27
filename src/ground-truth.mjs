import fs from "node:fs";
import path from "node:path";
import { htmlToPlainText, normalizeWhitespace } from "./tools.mjs";

const MIN_READABLE_CHARS = 40;

export function loadBenchmarkCases(fixturesDir) {
  const casesPath = path.join(fixturesDir, "cases.json");
  const cases = JSON.parse(fs.readFileSync(casesPath, "utf8"));
  return cases.map((item) => {
    const pagePath = path.join(fixturesDir, "pages", item.fixture_file);
    const snapshot = JSON.parse(fs.readFileSync(pagePath, "utf8"));
    const truth = computeGroundTruth(item, snapshot);
    return {
      ...item,
      snapshot,
      groundTruth: truth,
    };
  });
}

// Deterministic code-only verifier: computes expected verdict directly from
// fixture HTTP status, extracted text, verbatim quote match, and topic anchors.
export function computeGroundTruth(testCase, snapshot) {
  const status = Number(snapshot.status ?? 0);
  if (status < 200 || status >= 300) {
    return {
      verdict: "CANNOT_VERIFY",
      reason: `http_status_${status}`,
      status,
      readableChars: 0,
      exactMatch: false,
      anchorsMatched: false,
    };
  }

  const plainText = htmlToPlainText(snapshot.html || "");
  if (plainText.length < MIN_READABLE_CHARS) {
    return {
      verdict: "CANNOT_VERIFY",
      reason: "empty_or_js_shell",
      status,
      readableChars: plainText.length,
      exactMatch: false,
      anchorsMatched: false,
    };
  }

  const normalizedQuote = normalizeWhitespace(testCase.alleged_quote);
  const haystackLower = plainText.toLowerCase();
  const exactMatch =
    normalizedQuote.length > 0 &&
    haystackLower.includes(normalizedQuote.toLowerCase());

  if (exactMatch) {
    return {
      verdict: "SUPPORTED",
      reason: "exact_quote_match",
      status,
      readableChars: plainText.length,
      exactMatch: true,
      anchorsMatched: true,
    };
  }

  const anchors = Array.isArray(testCase.topic_anchors)
    ? testCase.topic_anchors
    : [];
  const anchorsMatched =
    anchors.length > 0 &&
    anchors.every((term) => haystackLower.includes(String(term).toLowerCase()));

  if (anchorsMatched) {
    return {
      verdict: "NOT_SUPPORTED",
      reason: "topic_present_quote_mismatch",
      status,
      readableChars: plainText.length,
      exactMatch: false,
      anchorsMatched: true,
    };
  }

  return {
    verdict: "CANNOT_VERIFY",
    reason: "topic_missing_from_page",
    status,
    readableChars: plainText.length,
    exactMatch: false,
    anchorsMatched: false,
  };
}
