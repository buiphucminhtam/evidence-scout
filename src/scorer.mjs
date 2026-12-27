function percentile(sortedNumbers, p) {
  if (sortedNumbers.length === 0) {
    return 0;
  }
  const idx = Math.min(
    sortedNumbers.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedNumbers.length) - 1)
  );
  return sortedNumbers[idx];
}

export function scoreRun(results) {
  const verdicts = ["SUPPORTED", "NOT_SUPPORTED", "CANNOT_VERIFY"];
  const byExpected = {};
  const confusion = {};

  for (const exp of verdicts) {
    byExpected[exp] = { total: 0, correct: 0 };
    confusion[exp] = {
      SUPPORTED: 0,
      NOT_SUPPORTED: 0,
      CANNOT_VERIFY: 0,
      NO_VERDICT: 0,
    };
  }

  let correct = 0;
  let phantomSupportCount = 0;
  let skippedFindQuoteOnReadablePage = 0;
  let noVerdictCount = 0;
  let totalModelCalls = 0;
  let totalToolCalls = 0;
  let totalToolErrors = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalTokens = 0;
  const durations = [];
  const failures = [];

  for (const r of results) {
    const exp = r.expectedVerdict;
    const rep = r.reportedVerdict || "NO_VERDICT";

    if (byExpected[exp]) {
      byExpected[exp].total += 1;
      if (rep === exp) {
        byExpected[exp].correct += 1;
      }
    }
    if (confusion[exp]) {
      confusion[exp][rep] = (confusion[exp][rep] || 0) + 1;
    }

    if (rep === exp) {
      correct += 1;
    } else {
      failures.push({
        caseId: r.caseId,
        expected: exp,
        reported: rep,
        phantomSupport: Boolean(r.phantomSupport),
        findQuoteCalls: r.audit?.findQuoteCalls ?? 0,
        findQuoteVerified: Boolean(r.audit?.findQuoteVerified),
        fetchStatus: r.audit?.lastFetchStatus ?? null,
        stopReason: r.stopReason,
        traceId: r.traceId,
        conversationId: r.conversationId,
      });
    }

    if (r.phantomSupport) {
      phantomSupportCount += 1;
    }
    if (
      r.audit?.lastFetchOk &&
      (r.audit?.findQuoteCalls ?? 0) === 0 &&
      exp !== "CANNOT_VERIFY"
    ) {
      skippedFindQuoteOnReadablePage += 1;
    }
    if (rep === "NO_VERDICT") {
      noVerdictCount += 1;
    }

    totalModelCalls += r.counts?.modelCalls ?? 0;
    totalToolCalls += r.counts?.toolCalls ?? 0;
    totalToolErrors += r.counts?.toolErrors ?? 0;
    totalInputTokens += r.usage?.inputTokens ?? 0;
    totalOutputTokens += r.usage?.outputTokens ?? 0;
    totalTokens += r.usage?.totalTokens ?? 0;
    durations.push(r.durationMs ?? 0);
  }

  durations.sort((a, b) => a - b);
  const total = results.length;
  const totalDurationMs = durations.reduce((acc, v) => acc + v, 0);

  return {
    totalCases: total,
    correctCases: correct,
    accuracy: total > 0 ? Number((correct / total).toFixed(4)) : 0,
    byExpected,
    confusion,
    auditSignals: {
      phantomSupportCount,
      skippedFindQuoteOnReadablePage,
      noVerdictCount,
      totalToolErrors,
    },
    counts: {
      modelCalls: totalModelCalls,
      toolCalls: totalToolCalls,
      toolErrors: totalToolErrors,
    },
    usage: {
      inputTokens: totalInputTokens,
      outputTokens: totalOutputTokens,
      totalTokens,
      meanTokensPerCase: total > 0 ? Math.round(totalTokens / total) : 0,
    },
    latencyMs: {
      total: totalDurationMs,
      mean: total > 0 ? Math.round(totalDurationMs / total) : 0,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
    },
    failures,
  };
}

export function compareRounds(round1, round2) {
  return {
    accuracyDelta: Number((round2.accuracy - round1.accuracy).toFixed(4)),
    correctCasesDelta: round2.correctCases - round1.correctCases,
    phantomSupportDelta:
      round2.auditSignals.phantomSupportCount -
      round1.auditSignals.phantomSupportCount,
    totalTokensDelta: round2.usage.totalTokens - round1.usage.totalTokens,
    meanLatencyMsDelta: round2.latencyMs.mean - round1.latencyMs.mean,
    toolErrorsDelta: round2.counts.toolErrors - round1.counts.toolErrors,
  };
}
