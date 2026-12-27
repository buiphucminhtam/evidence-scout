import fs from "node:fs";
import { compareRounds } from "./scorer.mjs";

function loadRun(filePath) {
  const data = JSON.parse(fs.readFileSync(filePath, "utf8"));
  if (!data.summary || !Array.isArray(data.results)) {
    throw new Error(`Invalid run log format: ${filePath}`);
  }
  return data;
}

function summarizeFailureModes(run) {
  const buckets = {
    phantom_support: [],
    skipped_find_quote: [],
    altered_fact_missed: [],
    unavailable_misclassified: [],
    no_verdict_reported: [],
    tool_errors: [],
  };

  for (const r of run.results) {
    if (r.phantomSupport) {
      buckets.phantom_support.push(r.caseId);
    }
    if (
      r.audit?.lastFetchOk &&
      (r.audit?.findQuoteCalls ?? 0) === 0 &&
      r.expectedVerdict !== "CANNOT_VERIFY"
    ) {
      buckets.skipped_find_quote.push(r.caseId);
    }
    if (r.expectedVerdict === "NOT_SUPPORTED" && !r.verdictCorrect) {
      buckets.altered_fact_missed.push(`${r.caseId} (reported ${r.reportedVerdict})`);
    }
    if (r.expectedVerdict === "CANNOT_VERIFY" && !r.verdictCorrect) {
      buckets.unavailable_misclassified.push(
        `${r.caseId} (reported ${r.reportedVerdict}, status=${r.audit?.lastFetchStatus})`
      );
    }
    if (r.reportedVerdict === "NO_VERDICT") {
      buckets.no_verdict_reported.push(r.caseId);
    }
    if ((r.counts?.toolErrors ?? 0) > 0) {
      buckets.tool_errors.push(`${r.caseId} (${r.counts.toolErrors} err)`);
    }
  }
  return buckets;
}

function main() {
  const files = process.argv.slice(2);
  if (files.length === 0 || files.length > 2) {
    console.error(
      "Usage: node src/analyze-runs.mjs <round1.json> [round2.json]"
    );
    process.exit(2);
  }

  const r1 = loadRun(files[0]);
  if (r1.meta?.isMockRun) {
    console.log(
      "WARNING: Input file is a MOCK run. Never cite mock metrics in a submission."
    );
  }

  console.log("=== Round 1 Diagnosis ===");
  console.log(`Model: ${r1.meta?.model} | Round: ${r1.meta?.round}`);
  console.log(
    `Score: ${r1.summary.correctCases}/${r1.summary.totalCases} (${(r1.summary.accuracy * 100).toFixed(1)}%)`
  );
  console.log(
    `Tokens: total=${r1.summary.usage.totalTokens} (in=${r1.summary.usage.inputTokens}, out=${r1.summary.usage.outputTokens})`
  );
  console.log(
    `Latency: mean=${r1.summary.latencyMs.mean}ms, p50=${r1.summary.latencyMs.p50}ms, p95=${r1.summary.latencyMs.p95}ms`
  );
  console.log("Observed Failure Modes:", JSON.stringify(summarizeFailureModes(r1), null, 2));

  if (files.length === 2) {
    const r2 = loadRun(files[1]);
    if (r2.meta?.isMockRun) {
      console.log(
        "WARNING: Round 2 file is a MOCK run. Never cite mock metrics in a submission."
      );
    }
    const delta = compareRounds(r1.summary, r2.summary);
    console.log("\n=== Round 1 vs Round 2 Comparison ===");
    console.log("| Metric | Round 1 | Round 2 | Delta |");
    console.log("|---|---:|---:|---:|");
    console.log(
      `| Correct / 24 | ${r1.summary.correctCases}/${r1.summary.totalCases} | ${r2.summary.correctCases}/${r2.summary.totalCases} | ${delta.correctCasesDelta >= 0 ? "+" : ""}${delta.correctCasesDelta} |`
    );
    console.log(
      `| Phantom SUPPORTED | ${r1.summary.auditSignals.phantomSupportCount} | ${r2.summary.auditSignals.phantomSupportCount} | ${delta.phantomSupportDelta >= 0 ? "+" : ""}${delta.phantomSupportDelta} |`
    );
    console.log(
      `| Total tokens | ${r1.summary.usage.totalTokens} | ${r2.summary.usage.totalTokens} | ${delta.totalTokensDelta >= 0 ? "+" : ""}${delta.totalTokensDelta} |`
    );
    console.log(
      `| Mean latency (ms) | ${r1.summary.latencyMs.mean} | ${r2.summary.latencyMs.mean} | ${delta.meanLatencyMsDelta >= 0 ? "+" : ""}${delta.meanLatencyMsDelta} |`
    );
    console.log(
      `| Tool errors | ${r1.summary.counts.toolErrors} | ${r2.summary.counts.toolErrors} | ${delta.toolErrorsDelta >= 0 ? "+" : ""}${delta.toolErrorsDelta} |`
    );
  }
}

main();
