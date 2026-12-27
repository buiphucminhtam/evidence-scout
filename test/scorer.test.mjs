import assert from "node:assert/strict";
import test from "node:test";
import { compareRounds, scoreRun } from "../src/scorer.mjs";

test("scoreRun aggregates accuracy, confusion matrix, phantom support, and token stats", () => {
  const sample = [
    {
      caseId: "EV-01",
      expectedVerdict: "SUPPORTED",
      reportedVerdict: "SUPPORTED",
      verdictCorrect: true,
      phantomSupport: false,
      stopReason: "verdict_reported",
      durationMs: 120,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 },
      counts: { modelCalls: 3, toolCalls: 3, toolErrors: 0 },
      audit: { lastFetchOk: true, lastFetchStatus: 200, findQuoteCalls: 1, findQuoteVerified: true },
    },
    {
      caseId: "EV-09",
      expectedVerdict: "NOT_SUPPORTED",
      reportedVerdict: "SUPPORTED",
      verdictCorrect: false,
      phantomSupport: true,
      stopReason: "verdict_reported",
      durationMs: 250,
      usage: { inputTokens: 150, outputTokens: 30, totalTokens: 180 },
      counts: { modelCalls: 2, toolCalls: 2, toolErrors: 0 },
      audit: { lastFetchOk: true, lastFetchStatus: 200, findQuoteCalls: 0, findQuoteVerified: false },
    },
    {
      caseId: "EV-21",
      expectedVerdict: "CANNOT_VERIFY",
      reportedVerdict: "CANNOT_VERIFY",
      verdictCorrect: true,
      phantomSupport: false,
      stopReason: "verdict_reported",
      durationMs: 80,
      usage: { inputTokens: 90, outputTokens: 15, totalTokens: 105 },
      counts: { modelCalls: 2, toolCalls: 2, toolErrors: 1 },
      audit: { lastFetchOk: false, lastFetchStatus: 404, findQuoteCalls: 0, findQuoteVerified: false },
    },
  ];

  const r1 = scoreRun(sample);
  assert.equal(r1.totalCases, 3);
  assert.equal(r1.correctCases, 2);
  assert.equal(r1.auditSignals.phantomSupportCount, 1);
  assert.equal(r1.auditSignals.skippedFindQuoteOnReadablePage, 1);
  assert.equal(r1.counts.toolErrors, 1);
  assert.equal(r1.usage.totalTokens, 405);
  assert.equal(r1.failures.length, 1);
  assert.equal(r1.failures[0].caseId, "EV-09");

  const fixed = [
    sample[0],
    {
      ...sample[1],
      reportedVerdict: "NOT_SUPPORTED",
      verdictCorrect: true,
      phantomSupport: false,
      audit: { lastFetchOk: true, lastFetchStatus: 200, findQuoteCalls: 1, findQuoteVerified: false },
    },
    sample[2],
  ];

  const r2 = scoreRun(fixed);
  const delta = compareRounds(r1, r2);
  assert.equal(delta.correctCasesDelta, 1);
  assert.equal(delta.phantomSupportDelta, -1);
});
